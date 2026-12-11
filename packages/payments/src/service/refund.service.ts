import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import type { RefundRequest } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import type { Logger } from 'pino';
import {
    PAYMENTS_AUDIT_EVENTS,
    PAYMENTS_ERROR_CODES,
    PAYMENT_EVENTS,
    RETURN_DESCRIPTION_MIN_LENGTH,
    RETURN_EVIDENCE_MIN_PHOTOS,
} from '../constants/payments.constant';
import type { IPaymentsAuditRecorder } from '../domain/interfaces/audit-recorder.port';
import type { IClaimRevocation } from '../domain/interfaces/claim-revocation.interface';
import type {
    IFinancePostings,
    IRoyaltyReversal,
} from '../domain/interfaces/finance-postings.interface';
import type { IOrderLedger } from '../domain/interfaces/order-ledger.interface';
import type { CreateRefundResult, IPaymentGateway } from '../domain/interfaces/payment-gateway.interface';
import type { IReturnEvidenceMedia } from '../domain/interfaces/return-evidence.interface';
import { gatewayFailure } from '../domain/gateway-error';
import { toMinorUnits } from '../domain/minor-units';
import type { PaymentAccess } from '../domain/payment-access';
import { PaymentScope, requireRefund } from '../domain/payment-access';
import {
    REFUND_TRANSITIONS,
    canTransition,
    refundActions,
    resaleBlockUntil,
} from '../domain/refund-workflow';
import type {
    ApproveRefundDto,
    ConfirmReturnDto,
    ListRefundsQuery,
    ProcessRefundDto,
    RefundEvidenceView,
    RefundView,
    RejectRefundDto,
    RequestRefundDto,
    ReturnEvidenceUploadDto,
    ReturnEvidenceUploadView,
} from '../dto/payments.dto';
import type { GatewayConfigRepository } from '../repository/gateway-config.repository';
import type { PaymentRepository } from '../repository/payment.repository';
import type { RefundRepository, RefundRow } from '../repository/refund.repository';

/** The order facts a refund is checked against. */
type OrderSummary = NonNullable<Awaited<ReturnType<IOrderLedger['findOrderSummary']>>>;

/** Why one attached photo was refused. Reported per asset, all at once. */
export type EvidenceProblem =
    | 'NOT_FOUND'
    | 'WRONG_ORDER'
    | 'NOT_UPLOADED'
    | 'ARCHIVED'
    | 'REJECTED_BY_SCAN'
    | 'ALREADY_ATTACHED';

export interface RefundServiceDeps {
    refunds: RefundRepository;
    payments: PaymentRepository;
    gatewayConfigs: GatewayConfigRepository;
    orders: IOrderLedger;
    finance: IFinancePostings;
    royalties: IRoyaltyReversal;
    claims: IClaimRevocation;
    gateway?: IPaymentGateway | undefined;
    /**
     * Photo evidence on returns. Absent on a deployment with no media bucket:
     * reads still work (photos show without URLs), but a buyer cannot place a
     * physical return, because the evidence it requires cannot be taken.
     */
    evidence?: IReturnEvidenceMedia | undefined;
    /** Days after delivery a return may be placed. RETURN_WINDOW_DAYS. */
    returnWindowDays: number;
    /** Injected for tests. */
    now?: () => Date;
    eventBus: IEventBus;
    audit: IPaymentsAuditRecorder;
    logger: Logger;
}

/** A provider refund object, as the webhook hands it over. */
export interface GatewayRefundUpdate {
    /** The provider event type — `refund.created`, `refund.updated`, `refund.failed`. */
    eventType: string;
    gatewayRefundId: string;
    status: 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'CANCELED';
    failureReason: string | null;
    /** `metadata.refundRequestId` — present on refunds this platform issued. */
    refundRequestId: string | null;
    /** The charge it refunds: PaymentIntent and/or Charge ids. */
    paymentRefs: string[];
    /** In minor units, as the provider reports it. */
    amountMinor: number | null;
    occurredAt: Date;
    correlationId: string;
}

/**
 * The refund workflow, end to end.
 *
 * The design document's day-15-to-21 sequence, as five methods:
 *
 *     createEvidenceUpload   (a return only) one upload URL per photo
 *     request        buyer or support raises it — a buyer's return must
 *                    carry photos and a real description
 *     confirmReturn  the warehouse has the item, and the tag's condition
 *     approve        a HitBox admin decides, with the item in hand
 *     process        the money goes back, the claim is revoked, the tag is
 *                    quarantined, and the royalty is reversed
 *     reject         none of the above
 *
 * `process` is the interesting one, because a HitBox refund is four different
 * reversals that have to happen together:
 *
 *   1. **the money** — back to the buyer through the provider;
 *   2. **the ownership** — the buyer's claim on the physical item is revoked,
 *      or they keep a certificate of authenticity for something they returned;
 *   3. **the tag** — quarantined for 90 days if it came back damaged, because
 *      a tag that "stopped responding" may equally have been cloned;
 *   4. **the royalty** — reversed via an adjustment entry, never by deleting
 *      the accrual, so the artist's statement still shows what happened.
 *
 * Steps 2 and 4 are other modules' jobs and happen through ports. Step 2
 * failing does not roll back step 1 — the money is already gone — so it is
 * recorded, alerted on, and left for an operator rather than retried blindly.
 */
export class RefundService {
    constructor(private readonly deps: RefundServiceDeps) { }

    // ── 0. Return photos ────────────────────────────────────────────────────

    /**
     * An upload URL for one photo of the item being returned.
     *
     * Step one of placing a return: the client calls this once per photo,
     * PUTs each file straight to storage, then sends the asset ids with
     * `POST /refunds`. The same eligibility rules as the request itself run
     * here, so a buyer is told "this order can't be refunded" before they
     * spend time photographing it rather than after.
     */
    async createEvidenceUpload(
        dto: ReturnEvidenceUploadDto,
        callerId: string,
        access: PaymentAccess,
    ): Promise<ReturnEvidenceUploadView> {
        const media = this.requireEvidenceMedia();
        // Photos exist only for a return, so the return window applies.
        await this.requireRaisable(dto.orderId, callerId, access, { physicalReturn: true });
        const upload = await media.createUpload({
            orderId: dto.orderId,
            uploadedById: callerId,
            fileName: dto.fileName,
            mimeType: dto.mimeType,
            sizeBytes: dto.sizeBytes,
        });
        return {
            assetId: upload.assetId,
            uploadUrl: upload.uploadUrl,
            expiresIn: upload.expiresIn,
            requiredHeaders: upload.requiredHeaders,
        };
    }

    // ── 1. Request ──────────────────────────────────────────────────────────

    /**
     * A refund is asked for. When the buyer is placing a **return** — a
     * physical item going back — they must also say what is wrong
     * (RETURN_DESCRIPTION_MIN_LENGTH characters) and show it (at least
     * RETURN_EVIDENCE_MIN_PHOTOS photo). That is what the warehouse inspects
     * the parcel against and what an approver decides on; a return with
     * neither is unreviewable.
     *
     * Staff raising a return on a buyer's behalf may attach photos but are not
     * made to — the buyer may have reported it by phone, and the warehouse
     * inspection is the evidence there.
     */
    async request(
        dto: RequestRefundDto,
        requestedById: string,
        access: PaymentAccess,
    ): Promise<RefundView> {
        const order = await this.requireRaisable(dto.orderId, requestedById, access, {
            physicalReturn: dto.physicalReturnRequired,
            orderLineId: dto.orderLineId ?? null,
        });

        const isBuyerReturn = dto.physicalReturnRequired && order.buyerId === requestedById;
        if (isBuyerReturn) {
            if (dto.reason.trim().length < RETURN_DESCRIPTION_MIN_LENGTH) {
                throw AppError.badRequest(
                    `Describe what is wrong with the item in at least ${RETURN_DESCRIPTION_MIN_LENGTH} characters.`,
                    PAYMENTS_ERROR_CODES.RETURN_DESCRIPTION_TOO_SHORT,
                    { minLength: RETURN_DESCRIPTION_MIN_LENGTH, length: dto.reason.trim().length },
                );
            }
            if (dto.evidenceAssetIds.length < RETURN_EVIDENCE_MIN_PHOTOS) {
                throw AppError.badRequest(
                    'Add at least one photo of the item you are returning.',
                    PAYMENTS_ERROR_CODES.RETURN_EVIDENCE_REQUIRED,
                    { minPhotos: RETURN_EVIDENCE_MIN_PHOTOS },
                );
            }
        }

        // A refund is against ONE line, so it is checked against that line's balance
        // and the order's. An order with a single line needs no line named.
        const line = this.resolveLine(order, dto.orderLineId);
        if (dto.quantity !== undefined && line && dto.quantity > line.quantity) {
            throw AppError.badRequest(
                `This item has ${line.quantity} unit${line.quantity === 1 ? '' : 's'}; you cannot return ${dto.quantity}.`,
                PAYMENTS_ERROR_CODES.REFUND_QUANTITY_INVALID,
                { orderLineId: line.id, units: line.quantity, requested: dto.quantity },
            );
        }

        const orderRefundable = Prisma.Decimal.max(
            new Prisma.Decimal(0),
            new Prisma.Decimal(order.amount).minus(order.refundedAmount ?? '0'),
        );
        const lineRefundable = line
            ? Prisma.Decimal.max(new Prisma.Decimal(0), new Prisma.Decimal(line.lineTotal).minus(line.refundedAmount))
            : null;
        const refundable = lineRefundable ? Prisma.Decimal.min(lineRefundable, orderRefundable) : orderRefundable;
        const requested = dto.amount ? new Prisma.Decimal(dto.amount) : refundable;
        if (refundable.lessThanOrEqualTo(0) || requested.lessThanOrEqualTo(0)) {
            throw AppError.badRequest(
                refundable.lessThanOrEqualTo(0)
                    ? 'Nothing is left to refund on this item.'
                    : 'The refund amount must be more than zero.',
                PAYMENTS_ERROR_CODES.REFUND_AMOUNT_INVALID,
                { orderLineId: line?.id ?? null, refundable: refundable.toFixed(2) },
            );
        }
        if (requested.greaterThan(refundable)) {
            throw AppError.badRequest(
                'This would refund more than was charged for it.',
                PAYMENTS_ERROR_CODES.AMOUNT_EXCEEDS_CAPTURE,
                {
                    orderLineId: line?.id ?? null,
                    charged: (line ? new Prisma.Decimal(line.lineTotal) : new Prisma.Decimal(order.amount)).toFixed(2),
                    alreadyRefunded: (line ? new Prisma.Decimal(line.refundedAmount) : new Prisma.Decimal(order.refundedAmount ?? '0')).toFixed(2),
                    refundable: refundable.toFixed(2),
                    requested: requested.toFixed(2),
                },
            );
        }

        await this.assertEvidenceUsable(dto.evidenceAssetIds, order, requestedById);

        const now = new Date();
        let refund: RefundRow;
        try {
            refund = await this.deps.refunds.create(
                {
                    id: randomUUID(),
                    orderId: dto.orderId,
                    orderLineId: line?.id ?? null,
                    quantity: dto.quantity ?? null,
                    requestedById,
                    reason: dto.reason,
                    reasonCode: dto.reasonCode,
                    // A physical item goes straight to AWAITING_RETURN: there is no
                    // state in which someone has decided to approve it yet, and
                    // starting at REQUESTED would make the return look optional.
                    status: dto.physicalReturnRequired ? 'AWAITING_RETURN' : 'REQUESTED',
                    amount: requested,
                    currency: order.currency as never,
                    physicalReturnRequired: dto.physicalReturnRequired,
                    createdAt: now,
                    updatedAt: now,
                },
                { mediaAssetIds: dto.evidenceAssetIds, attachedById: requestedById },
            );
        } catch (error) {
            // Lost a race for a photo to another return between the check above
            // and the insert — the unique index caught it.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                throw AppError.conflict(
                    'One of these photos was just attached to another return.',
                    PAYMENTS_ERROR_CODES.RETURN_EVIDENCE_INVALID,
                );
            }
            throw error;
        }

        await this.deps.eventBus.publish(PAYMENT_EVENTS.REFUND_REQUESTED, {
            refundRequestId: refund.id,
            orderId: dto.orderId,
            orderLineId: line?.id ?? null,
            amount: requested.toFixed(2),
            currency: order.currency,
            reasonCode: dto.reasonCode,
            evidenceCount: dto.evidenceAssetIds.length,
        });
        this.deps.logger.info(
            {
                refundRequestId: refund.id,
                orderId: dto.orderId,
                reasonCode: dto.reasonCode,
                evidenceCount: dto.evidenceAssetIds.length,
            },
            'refund requested',
        );

        return this.toView(refund, access, await this.loadEvidence(refund.id));
    }

    /**
     * The line a refund is against: the one named, else the order's only line.
     * An order with several lines must say which. An order with no line rows at all
     * (it predates them) has none, and is refunded as a whole.
     */
    private resolveLine(order: OrderSummary, orderLineId?: string | null): OrderSummary['lines'][number] | null {
        const lines = order.lines ?? [];
        if (orderLineId) {
            const found = lines.find((l) => l.id === orderLineId);
            if (!found) {
                throw AppError.notFound('That item is not on this order.', PAYMENTS_ERROR_CODES.ORDER_LINE_NOT_FOUND);
            }
            return found;
        }
        if (lines.length === 1) return lines[0]!;
        if (lines.length === 0) return null;
        throw AppError.badRequest(
            'This order has several items. Say which one to refund (orderLineId).',
            PAYMENTS_ERROR_CODES.ORDER_LINE_REQUIRED,
            { lines: lines.map((l) => ({ id: l.id, position: l.position, lineTotal: l.lineTotal })) },
        );
    }

    /**
     * The order behind a new refund, once it is established that this caller
     * may raise one on it and that it is in a state to be refunded. Shared by
     * the request and by the photo upload that precedes it.
     */
    private async requireRaisable(
        orderId: string,
        callerId: string,
        access: PaymentAccess,
        options: { physicalReturn: boolean; orderLineId?: string | null },
    ): Promise<OrderSummary> {
        const order = await this.deps.orders.findOrderSummary(orderId);
        if (!order) {
            throw AppError.notFound('Order not found.', PAYMENTS_ERROR_CODES.NOT_FOUND);
        }

        // A buyer may raise a refund on their own order; anyone else needs the
        // refund grant. Support raising one on a buyer's behalf is the second
        // case, not a special third one.
        if (order.buyerId !== callerId) {
            requireRefund(access, 'raise a refund on another buyer’s order');
        }

        if (!['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'].includes(order.status)) {
            throw AppError.badRequest(
                `An order that is ${order.status} cannot be refunded.`,
                PAYMENTS_ERROR_CODES.NOT_REFUNDABLE,
                { status: order.status },
            );
        }

        // One refund at a time PER LINE: the lines of an order are refunded independently.
        // With several lines and none named (the photo upload does not say), there is
        // nothing to compare against yet; the request itself checks the line it names.
        const lines = order.lines ?? [];
        const targetLineId = options.orderLineId ?? (lines.length === 1 ? lines[0]!.id : null);
        const open = lines.length > 1 && !targetLineId
            ? null
            : await this.deps.refunds.findOpenForLine(orderId, targetLineId);
        if (open) {
            throw AppError.conflict(
                'A refund is already in progress for this item.',
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
                { refundRequestId: open.id, status: open.status },
            );
        }

        this.assertReturnWindow(order, callerId, options.physicalReturn);
        return order;
    }

    /**
     * RETURN_WINDOW_DAYS after delivery, then closed for good.
     *
     * Closed means two things:
     *   - **no return**, for anyone — buyer or staff, there is no override;
     *   - **no refund at all from the buyer** on that delivered order. Without
     *     this a buyer past the window could ask for a refund with
     *     `physicalReturnRequired: false` and keep the item.
     *
     * Staff may still raise a refund with nothing sent back (a goodwill
     * gesture, settling a complaint) — that is a decision, not a return.
     *
     * The window starts at `deliveredAt`. An order not yet delivered (or never
     * confirmed as delivered) has no window running yet.
     */
    private assertReturnWindow(order: OrderSummary, callerId: string, physicalReturn: boolean): void {
        if (!order.deliveredAt) return;
        const closesAt = new Date(order.deliveredAt.getTime() + this.deps.returnWindowDays * 86_400_000);
        const now = this.deps.now?.() ?? new Date();
        if (now < closesAt) return;
        if (!physicalReturn && order.buyerId !== callerId) return;

        throw AppError.badRequest(
            `The ${this.deps.returnWindowDays}-day return window for this order closed on ${closesAt.toISOString().slice(0, 10)}.`,
            PAYMENTS_ERROR_CODES.RETURN_WINDOW_CLOSED,
            {
                deliveredAt: order.deliveredAt.toISOString(),
                returnWindowEndsAt: closesAt.toISOString(),
                returnWindowDays: this.deps.returnWindowDays,
            },
        );
    }

    /**
     * Every attached photo must be one the caller uploaded, for this order,
     * whose bytes really are in storage, and that backs no other return.
     *
     * All problems are reported together, per asset, so a client can mark the
     * exact thumbnails to retry instead of discovering them one at a time.
     * Someone else's asset reports as NOT_FOUND — "that exists but is not
     * yours" would let ids be probed.
     */
    private async assertEvidenceUsable(
        assetIds: string[],
        order: OrderSummary,
        callerId: string,
    ): Promise<void> {
        if (assetIds.length === 0) return;
        const media = this.requireEvidenceMedia();

        const [assets, attached] = await Promise.all([
            media.inspect(assetIds),
            this.deps.refunds.findAttachedAssetIds(assetIds),
        ]);
        const byId = new Map(assets.map((asset) => [asset.id, asset]));
        const taken = new Set(attached);

        const problems: { assetId: string; problem: EvidenceProblem }[] = [];
        for (const assetId of assetIds) {
            const asset = byId.get(assetId);
            const problem: EvidenceProblem | null =
                !asset || asset.uploadedById !== callerId ? 'NOT_FOUND'
                    : asset.orderId !== order.orderId ? 'WRONG_ORDER'
                        : asset.archived ? 'ARCHIVED'
                            : asset.infected ? 'REJECTED_BY_SCAN'
                                : !asset.uploaded ? 'NOT_UPLOADED'
                                    : taken.has(assetId) ? 'ALREADY_ATTACHED'
                                        : null;
            if (problem) problems.push({ assetId, problem });
        }

        if (problems.length > 0) {
            throw AppError.badRequest(
                'Some photos cannot be attached to this return.',
                PAYMENTS_ERROR_CODES.RETURN_EVIDENCE_INVALID,
                { problems },
            );
        }
    }

    private requireEvidenceMedia(): IReturnEvidenceMedia {
        if (!this.deps.evidence) {
            // A 400 with its own code, like GATEWAY_UNAVAILABLE: the error
            // handler renders every 5xx AppError as an opaque 500, and the
            // client needs to be able to say *why* the return cannot be placed.
            throw AppError.badRequest(
                'Photo uploads are not available on this deployment, so a return cannot be placed here.',
                PAYMENTS_ERROR_CODES.EVIDENCE_STORAGE_UNAVAILABLE,
            );
        }
        return this.deps.evidence;
    }

    /** A refund's photos with signed URLs, for a detail response. */
    private async loadEvidence(refundRequestId: string): Promise<RefundEvidenceView[]> {
        const rows = await this.deps.refunds.findEvidence(refundRequestId);
        if (rows.length === 0) return [];
        const files = this.deps.evidence
            ? await this.deps.evidence.viewFiles(rows.map((row) => row.mediaAssetId))
            : [];
        const byId = new Map(files.map((file) => [file.assetId, file]));
        return rows.map((row) => {
            const file = byId.get(row.mediaAssetId);
            return {
                assetId: row.mediaAssetId,
                position: row.position,
                fileName: file?.fileName ?? null,
                mimeType: file?.mimeType ?? null,
                sizeBytes: file?.sizeBytes ?? null,
                url: file?.url ?? null,
                expiresIn: file?.expiresIn ?? null,
                attachedAt: row.createdAt.toISOString(),
            };
        });
    }

    // ── 2. Physical return ──────────────────────────────────────────────────

    /**
     * The warehouse has the item, and this is what the tag looked like.
     *
     * The tag condition is recorded here, not at approval, because it is an
     * observation rather than a decision — and because it is what the approval
     * is *based* on. It drives the resale quarantine computed at step 5.
     */
    async confirmReturn(
        id: string,
        dto: ConfirmReturnDto,
        access: PaymentAccess,
    ): Promise<RefundView> {
        requireRefund(access, 'confirm a physical return');
        const refund = await this.requireInScope(id, access);

        if (refund.status !== 'AWAITING_RETURN' && refund.status !== 'REQUESTED') {
            throw AppError.conflict(
                `A refund that is ${refund.status} is past the return step.`,
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
            );
        }

        const receivedAt = dto.receivedAt ?? new Date();
        const changed = await this.deps.refunds.transition({
            id,
            from: refund.status,
            data: {
                status: 'AWAITING_RETURN',
                physicalReturnConfirmedAt: receivedAt,
                nfcTagCondition: dto.nfcTagCondition,
            },
        });
        if (changed === 0) {
            throw AppError.conflict(
                'This refund changed while you were updating it.',
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
            );
        }

        await this.deps.audit.record({
            eventType: PAYMENTS_AUDIT_EVENTS.ORDER_REFUND,
            actor: { type: 'HITBOX_EMPLOYEE', id: access.userId },
            result: 'SUCCESS',
            resource: { type: 'RefundRequest', id },
            afterState: {
                physicalReturnConfirmedAt: receivedAt.toISOString(),
                nfcTagCondition: dto.nfcTagCondition,
                note: dto.note ?? null,
            },
            correlationId: randomUUID(),
        });

        return this.getById(id, access);
    }

    // ── 3. Approve / reject ─────────────────────────────────────────────────

    /**
     * A person decides.
     *
     * The physical-return gate is enforced here and can only be stepped past
     * with an explicit override *and* a reason — a lost shipment or a goodwill
     * refund is a legitimate thing to do, and it should be legible as a
     * decision in the trail rather than indistinguishable from a normal
     * approval.
     */
    async approve(
        id: string,
        dto: ApproveRefundDto,
        access: PaymentAccess,
    ): Promise<RefundView> {
        requireRefund(access, 'approve refunds');
        const refund = await this.requireInScope(id, access);

        if (!canTransition(refund.status, 'APPROVED')) {
            throw AppError.conflict(
                `A refund that is ${refund.status} cannot be approved.`,
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
                { allowed: REFUND_TRANSITIONS[refund.status] },
            );
        }

        const returnOutstanding =
            refund.physicalReturnRequired && refund.physicalReturnConfirmedAt === null;
        if (returnOutstanding && !dto.overridePhysicalReturn) {
            throw AppError.badRequest(
                'The item has not been confirmed as returned. Confirm the return, or approve with an explicit override and a reason.',
                PAYMENTS_ERROR_CODES.RETURN_NOT_CONFIRMED,
            );
        }

        const now = new Date();
        const changed = await this.deps.refunds.transition({
            id,
            from: refund.status,
            data: { status: 'APPROVED', approvedById: access.userId, approvedAt: now },
        });
        if (changed === 0) {
            throw AppError.conflict(
                'This refund changed while you were approving it.',
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
            );
        }

        await this.deps.audit.record({
            eventType: PAYMENTS_AUDIT_EVENTS.ORDER_REFUND,
            actor: { type: 'HITBOX_EMPLOYEE', id: access.userId },
            result: 'SUCCESS',
            resource: { type: 'RefundRequest', id },
            beforeState: { status: refund.status },
            afterState: {
                status: 'APPROVED',
                amount: refund.amount.toFixed(2),
                currency: refund.currency,
                note: dto.note ?? null,
                physicalReturnOverridden: returnOutstanding,
                overrideReason: dto.overrideReason ?? null,
            },
            correlationId: randomUUID(),
        });

        await this.deps.eventBus.publish(PAYMENT_EVENTS.REFUND_APPROVED, {
            refundRequestId: id,
            orderId: refund.orderId,
            amount: refund.amount.toFixed(2),
            currency: refund.currency,
        });

        return this.getById(id, access);
    }

    async reject(
        id: string,
        dto: RejectRefundDto,
        access: PaymentAccess,
    ): Promise<RefundView> {
        requireRefund(access, 'reject refunds');
        const refund = await this.requireInScope(id, access);

        if (!canTransition(refund.status, 'REJECTED')) {
            throw AppError.conflict(
                `A refund that is ${refund.status} cannot be rejected.`,
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
            );
        }

        const changed = await this.deps.refunds.transition({
            id,
            from: refund.status,
            data: { status: 'REJECTED', rejectionReason: dto.rejectionReason },
        });
        if (changed === 0) {
            throw AppError.conflict(
                'This refund changed while you were rejecting it.',
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
            );
        }

        await this.deps.audit.record({
            eventType: PAYMENTS_AUDIT_EVENTS.ORDER_REFUND,
            actor: { type: 'HITBOX_EMPLOYEE', id: access.userId },
            result: 'SUCCESS',
            resource: { type: 'RefundRequest', id },
            beforeState: { status: refund.status },
            afterState: { status: 'REJECTED', rejectionReason: dto.rejectionReason },
            correlationId: randomUUID(),
        });

        return this.getById(id, access);
    }

    // ── 4. Execute ──────────────────────────────────────────────────────────

    /**
     * The money goes back, and everything that followed the sale is undone.
     *
     * Deliberately sequential rather than one transaction, because the steps
     * span four modules and one external system and cannot share one. The
     * order is chosen so that a failure leaves the least-bad state:
     *
     *   1. gateway refund (or the operator's reference) — the irreversible bit
     *   2. mark the request PROCESSED — guarded, so this cannot run twice
     *   3. revoke the claim + quarantine the tag
     *   4. order → REFUNDED, and a returned unit back into stock
     *   5. book the refund in the platform ledger
     *   6. reverse the royalty
     *
     * The tag is dealt with BEFORE the unit is released (3 before 4): a unit
     * that came back damaged is quarantined first, so it is never on sale for
     * the moment in between. If that quarantine fails, the unit is not
     * released at all — an operator decides.
     *
     * A refund is against one order line. Before step 1 its amount is claimed
     * from the line's and the order's refundable balance in one atomic step
     * (given back if the money does not move), the order becomes REFUNDED only
     * when everything charged has been refunded, and only the units this refund
     * takes back are revoked and released.
     *
     * Steps 3 and 6 failing are logged loudly and left for an operator: the
     * money has already moved, and silently retrying a claim revocation
     * against a unit somebody has since transferred would do more damage than
     * an alert.
     */
    async process(
        id: string,
        dto: ProcessRefundDto,
        access: PaymentAccess,
        options: { issuedVia?: 'OPERATOR' | 'PROVIDER_DASHBOARD' } = {},
    ): Promise<RefundView> {
        requireRefund(access, 'execute refunds');
        const refund = await this.requireInScope(id, access);
        const correlationId = randomUUID();

        if (refund.status !== 'APPROVED') {
            throw AppError.conflict(
                `A refund that is ${refund.status} cannot be executed — approve it first.`,
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
            );
        }

        const order = await this.deps.orders.findOrderSummary(refund.orderId);
        if (!order) {
            throw AppError.notFound('Order not found.', PAYMENTS_ERROR_CODES.NOT_FOUND);
        }

        // 0. Claim the balance. Before any money moves, take this refund's amount out of
        //    the line's and the order's refundable balance in one atomic step, so two
        //    refunds racing for the last of it cannot both be paid. If the money then
        //    fails to move, the claim is given back. (An order with no line rows predates
        //    this and is refunded as a whole, without balances.)
        const hasLines = (order.lines ?? []).length > 0;
        let reserved: Extract<Awaited<ReturnType<IOrderLedger['reserveRefund']>>, { ok: true }> | null = null;
        if (hasLines) {
            const claim = await this.deps.orders.reserveRefund({
                orderId: refund.orderId,
                orderLineId: refund.orderLineId,
                amount: refund.amount.toFixed(2),
            });
            if (!claim.ok) {
                throw AppError.badRequest(
                    claim.reason === 'LINE_NOT_FOUND'
                        ? 'This refund names an item that is not on the order.'
                        : 'This would refund more than was charged. Something else has been refunded since this was requested.',
                    claim.reason === 'LINE_NOT_FOUND'
                        ? PAYMENTS_ERROR_CODES.ORDER_LINE_NOT_FOUND
                        : PAYMENTS_ERROR_CODES.AMOUNT_EXCEEDS_CAPTURE,
                    { reason: claim.reason, orderLineId: refund.orderLineId },
                );
            }
            reserved = claim;
        }
        const giveBack = async () => {
            if (!reserved) return;
            await this.deps.orders.releaseRefund({
                orderId: refund.orderId,
                orderLineId: reserved.orderLineId,
                amount: refund.amount.toFixed(2),
            });
        };

        // 1. Move the money.
        let gatewayRefundId = dto.gatewayRefundId ?? null;
        let issued: CreateRefundResult | null = null;
        try {
            if (!gatewayRefundId) {
                const settled = await this.deps.payments.findSettledForOrder(refund.orderId);
                if (!this.deps.gateway) {
                    throw AppError.badRequest(
                        'No payment provider is wired on this deployment. Issue the refund in the provider’s dashboard and supply its reference as gatewayRefundId.',
                        PAYMENTS_ERROR_CODES.GATEWAY_UNAVAILABLE,
                    );
                }
                if (!settled?.gatewayRef) {
                    throw AppError.badRequest(
                        'This order has no settled charge to refund.',
                        PAYMENTS_ERROR_CODES.NOT_REFUNDABLE,
                    );
                }
                const config = await this.deps.gatewayConfigs.resolve({
                    gateway: settled.gateway,
                    organizationId: order.organizationId,
                });
                if (!config) {
                    throw AppError.badRequest(
                        'No active payment configuration exists for this order.',
                        PAYMENTS_ERROR_CODES.NO_GATEWAY,
                    );
                }
                // A provider failure throws before anything here is written, so
                // the refund stays APPROVED and the button can simply be pressed
                // again.
                const result = await this.deps.gateway
                    .createRefund({
                        paymentGatewayRef: settled.gatewayRef,
                        amount: refund.amount.toFixed(2),
                        currency: refund.currency,
                        // Keyed on the refund request, so a retried execute cannot
                        // send the money twice.
                        idempotencyKey: `refund:${refund.id}`,
                        credentialsRef: config.credentialsRef,
                        reason: refund.reason,
                        reasonCode: refund.reasonCode,
                        metadata: { refundRequestId: refund.id, orderId: refund.orderId },
                    })
                    .catch((error: unknown) => gatewayFailure(error, 'issue this refund'));
                gatewayRefundId = result.gatewayRefundId;
                issued = result;
                this.deps.logger.info(
                    { refundRequestId: id, gatewayRefundId, settled: result.settled },
                    'refund issued through the payment provider',
                );
            }
        } catch (error) {
            // The money did not move (the provider refused, or there is no charge to
            // refund): the claimed balance goes back, and the refund stays APPROVED so
            // the button can simply be pressed again.
            await giveBack();
            throw error;
        }

        // 2. Lock the request. Guarded: two operators pressing execute produce
        //    one PROCESSED and one conflict.
        const processedAt = dto.processedAt ?? new Date();
        const nfcCondition = refund.nfcTagCondition;
        const blockedUntil = resaleBlockUntil(nfcCondition, processedAt);

        const changed = await this.deps.refunds.transition({
            id,
            from: 'APPROVED',
            data: {
                status: 'PROCESSED',
                gatewayRefundId,
                processedAt,
                resaleBlockedUntil: blockedUntil,
            },
        });
        if (changed === 0) {
            // Someone else executed it first (and claimed the balance themselves): give
            // back the claim this second attempt made, or the refund would count twice.
            await giveBack();
            throw AppError.conflict(
                'This refund was already executed.',
                PAYMENTS_ERROR_CODES.INVALID_TRANSITION,
            );
        }

        // The provider's first word on the money. Only over nothing: the
        // `refund.created` webhook can beat this line, and it knows better.
        if (issued) {
            await this.deps.refunds.setGatewayStatus({
                id,
                status: issued.settled ? 'SUCCEEDED' : 'PENDING',
                failureReason: null,
                at: processedAt,
                onlyIfUnset: true,
            });
        }

        // 3. Ownership and the tag — before the units are released (4).
        //    Which units this refund takes back: the number it names (`quantity`); else
        //    every remaining unit of the line when the line is refunded in full or a
        //    return was confirmed; else none, because a goodwill refund of part of the
        //    price leaves the buyer with the item and its claim.
        let claimRevokedAt: Date | null = null;
        let tagSettled = true;
        let units: { unitId?: string | null; skuId: string; claimId: string | null }[];
        if (reserved) {
            const found = await this.deps.orders.findLineUnits({
                orderId: refund.orderId,
                orderLineId: reserved.orderLineId,
            });
            const remaining = (found?.units ?? []).filter((unit) => !unit.released);
            const takesAll = reserved.lineFullyRefunded || refund.physicalReturnConfirmedAt !== null;
            const count = refund.quantity ?? (takesAll ? remaining.length : 0);
            units = remaining.slice(0, count);
        } else {
            units = order.skuId ? [{ skuId: order.skuId, claimId: order.claimId }] : [];
        }
        for (const unit of units) {
            try {
                const revocation = await this.deps.claims.revokeClaim({
                    skuId: unit.skuId,
                    claimId: unit.claimId,
                    reason: `Refund ${refund.id}: ${refund.reason}`,
                    actorId: access.userId,
                    resaleBlockedUntil: blockedUntil,
                });
                if (revocation.revoked && !claimRevokedAt) {
                    claimRevokedAt = processedAt;
                    await this.deps.refunds.transition({
                        id,
                        from: 'PROCESSED',
                        data: { claimRevokedAt: processedAt },
                    });
                }
            } catch (error) {
                tagSettled = false;
                this.deps.logger.error(
                    { err: error, refundRequestId: id, skuId: unit.skuId },
                    'refund executed but the claim could not be revoked — manual intervention required',
                );
            }
        }

        // 4. The order, and the unit back into stock once it is physically
        //    back. Held back when the tag step failed: a unit whose claim or
        //    quarantine did not land must not go on sale by default.
        const unitReturned = refund.physicalReturnConfirmedAt !== null && tagSettled;
        await this.deps.orders.markRefunded({
            orderId: refund.orderId,
            refundedAt: processedAt,
            refundRequestId: refund.id,
            actorId: access.userId,
            unitReturned,
            // Only this line, and only the units that come back. The order itself becomes
            // REFUNDED once everything it was charged has been refunded, not before.
            ...(reserved
                ? { orderLineId: reserved.orderLineId, releaseSkuIds: units.map((unit) => unit.skuId) }
                : {}),
        });

        // 5. The platform's books.
        await this.deps.finance.postRefund({
            orderId: refund.orderId,
            refundRequestId: refund.id,
            amount: refund.amount.toFixed(2),
            currency: refund.currency,
            description: `Refund: ${refund.reason}`,
        });

        // 6. The artist's royalty. It is accrued per unit at the sale, so it is taken
        //    back the same way: the whole order's when it has been refunded in full,
        //    otherwise only the units this refund takes back. Not yet paid out, it is
        //    cancelled; already paid (a late return), finance deducts it from the
        //    artist's next quarterly payout instead. A goodwill refund of part of the
        //    price takes back no unit, so it leaves the royalty alone, and the log
        //    says so rather than quietly.
        const takenBack = units.map((unit) => unit.skuId);
        const takenBackUnits = units
            .map((unit) => unit.unitId)
            .filter((id): id is string => typeof id === 'string');
        if (!reserved || reserved.orderFullyRefunded || takenBack.length > 0) {
            try {
                await this.deps.royalties.reverseForOrder({
                    orderId: refund.orderId,
                    reason: `Refund ${refund.id}: ${refund.reason}`,
                    reasonCode: 'REFUND_REVERSAL',
                    actorId: access.userId,
                    refundRequestId: refund.id,
                    correlationId,
                    ...(reserved && !reserved.orderFullyRefunded
                        ? { skuIds: takenBack, orderLineUnitIds: takenBackUnits }
                        : {}),
                });
            } catch (error) {
                this.deps.logger.error(
                    { err: error, refundRequestId: id, orderId: refund.orderId },
                    'refund executed but the royalty could not be reversed — manual intervention required',
                );
            }
        } else {
            this.deps.logger.info(
                { refundRequestId: id, orderId: refund.orderId, orderLineId: reserved.orderLineId },
                'partial refund took back no unit, so no royalty was reversed',
            );
        }

        await this.deps.audit.record({
            eventType: PAYMENTS_AUDIT_EVENTS.REFUND_PROCESS,
            actor: { type: 'HITBOX_EMPLOYEE', id: access.userId },
            result: 'SUCCESS',
            organizationId: order.organizationId,
            resource: { type: 'RefundRequest', id },
            beforeState: { status: 'APPROVED' },
            afterState: {
                status: 'PROCESSED',
                gatewayRefundId,
                amount: refund.amount.toFixed(2),
                currency: refund.currency,
                nfcTagCondition: nfcCondition,
                resaleBlockedUntil: blockedUntil?.toISOString() ?? null,
                claimRevokedAt: claimRevokedAt?.toISOString() ?? null,
                issuedVia: issued ? 'GATEWAY_ADAPTER' : (options.issuedVia ?? 'OPERATOR'),
                orderLineId: reserved?.orderLineId ?? null,
                unitsTakenBack: units.length,
                lineRefunded: reserved?.lineRefunded ?? null,
                orderRefunded: reserved?.orderRefunded ?? null,
                orderFullyRefunded: reserved?.orderFullyRefunded ?? null,
            },
            correlationId,
        });

        await this.deps.eventBus.publish(PAYMENT_EVENTS.REFUND_PROCESSED, {
            refundRequestId: id,
            orderId: refund.orderId,
            orderLineId: reserved?.orderLineId ?? null,
            amount: refund.amount.toFixed(2),
            currency: refund.currency,
            claimRevoked: claimRevokedAt !== null,
            orderFullyRefunded: reserved?.orderFullyRefunded ?? true,
        });

        return this.getById(id, access);
    }

    // ── 5. What the provider says afterwards ────────────────────────────────

    /**
     * A `refund.*` webhook: the provider's view of a refund's money.
     *
     * Three cases:
     *
     *   **A refund this platform knows** (by the `refundRequestId` the adapter
     *   put in metadata, or by `gatewayRefundId`) — record the provider status.
     *   FAILED / CANCELED after PROCESSED is the dangerous one: the order says
     *   REFUNDED and the buyer has no money. Nothing is rolled back
     *   automatically — the claim was revoked and the royalty reversed on
     *   purpose, and undoing those by webhook is worse than a person deciding —
     *   so it is flagged (`gatewayStatus` FAILED), audited, logged at error and
     *   published as `payments.refund.failed` for an operator.
     *
     *   **A refund issued in the provider's dashboard** for an order whose
     *   refund is APPROVED and not yet paid, for the same amount — that is an
     *   operator who paid it out there instead of pressing Process. It is
     *   processed now, exactly as Process would, as the approver.
     *
     *   **Anything else** (no approved refund, different amount) — money left
     *   outside the workflow. Audited and published as
     *   `payments.refund.unmatched` once, on `refund.created`; never acted on.
     */
    async applyGatewayRefundUpdate(update: GatewayRefundUpdate): Promise<void> {
        let refund = update.refundRequestId
            ? await this.deps.refunds.findById(update.refundRequestId)
            : null;
        // Metadata is only a hint: it must agree with a recorded provider id.
        if (refund?.gatewayRefundId && refund.gatewayRefundId !== update.gatewayRefundId) refund = null;
        refund ??= await this.deps.refunds.findByGatewayRefundId(update.gatewayRefundId);

        if (!refund) {
            await this.matchProviderIssuedRefund(update);
            return;
        }

        const providerFailed = (status: string | null) => status === 'FAILED' || status === 'CANCELED';
        const previous = refund.gatewayStatus;
        const changed = await this.deps.refunds.setGatewayStatus({
            id: refund.id,
            status: update.status,
            failureReason: update.failureReason,
            at: update.occurredAt,
        });
        if (changed === 0) return; // already knew — a retried or out-of-order delivery

        // The refunded balance is money that really went back. A paid refund the
        // provider then FAILS or CANCELS gave the buyer nothing, so it is taken out of
        // the line's and the order's refunded total (and becomes refundable again);
        // should the provider reverse itself, it goes back in.
        if (refund.status === 'PROCESSED') {
            if (providerFailed(update.status) && !providerFailed(previous)) {
                await this.deps.orders.releaseRefund({
                    orderId: refund.orderId,
                    orderLineId: refund.orderLineId,
                    amount: refund.amount.toFixed(2),
                });
            } else if (!providerFailed(update.status) && providerFailed(previous)) {
                const retaken = await this.deps.orders.reserveRefund({
                    orderId: refund.orderId,
                    orderLineId: refund.orderLineId,
                    amount: refund.amount.toFixed(2),
                });
                if (!retaken.ok) {
                    this.deps.logger.error(
                        { refundRequestId: refund.id, orderId: refund.orderId, reason: retaken.reason },
                        'provider reversed a failed refund but its amount no longer fits the balance — manual action required',
                    );
                }
            }
        }

        if (providerFailed(update.status)) {
            await this.flagFailedRefund(refund, update);
        } else {
            this.deps.logger.info(
                { refundRequestId: refund.id, gatewayRefundId: update.gatewayRefundId, gatewayStatus: update.status },
                'provider refund status updated',
            );
        }
    }

    private async flagFailedRefund(refund: RefundRequest, update: GatewayRefundUpdate): Promise<void> {
        this.deps.logger.error(
            {
                refundRequestId: refund.id,
                orderId: refund.orderId,
                gatewayRefundId: update.gatewayRefundId,
                gatewayStatus: update.status,
                failureReason: update.failureReason,
                workflowStatus: refund.status,
            },
            'provider refund FAILED — the buyer was not paid back; manual action required',
        );
        await this.deps.audit.record({
            eventType: PAYMENTS_AUDIT_EVENTS.REFUND_PROCESS,
            actor: { type: 'SYSTEM', id: null },
            result: 'FAILURE',
            resource: { type: 'RefundRequest', id: refund.id },
            beforeState: { gatewayStatus: refund.gatewayStatus },
            afterState: {
                gatewayStatus: update.status,
                gatewayRefundId: update.gatewayRefundId,
                failureReason: update.failureReason,
                workflowStatus: refund.status,
            },
            correlationId: update.correlationId,
        });
        await this.deps.eventBus.publish(PAYMENT_EVENTS.REFUND_FAILED, {
            refundRequestId: refund.id,
            orderId: refund.orderId,
            amount: refund.amount.toFixed(2),
            currency: refund.currency,
            gatewayRefundId: update.gatewayRefundId,
            gatewayStatus: update.status,
            failureReason: update.failureReason,
        });
    }

    private async matchProviderIssuedRefund(update: GatewayRefundUpdate): Promise<void> {
        if (update.status === 'FAILED' || update.status === 'CANCELED') {
            this.deps.logger.warn(
                { gatewayRefundId: update.gatewayRefundId, gatewayStatus: update.status },
                'provider reported a failed refund this platform has no record of',
            );
            return;
        }

        let payment = null;
        for (const ref of update.paymentRefs) {
            payment = await this.deps.payments.findByGatewayRef(ref);
            if (payment) break;
        }
        if (!payment) {
            this.deps.logger.info(
                { gatewayRefundId: update.gatewayRefundId, paymentRefs: update.paymentRefs },
                'refund webhook for a charge this platform does not know',
            );
            return;
        }

        const candidate = await this.deps.refunds.findApprovedUnissuedForOrder(payment.orderId);
        const amountMatches =
            candidate !== null &&
            (update.amountMinor === null ||
                update.amountMinor === toMinorUnits(candidate.amount.toFixed(2), candidate.currency));

        if (candidate?.approvedById && amountMatches) {
            const access: PaymentAccess = {
                userId: candidate.approvedById,
                scope: PaymentScope.GLOBAL,
                organizationIds: null,
                canManage: false,
                canConfigure: false,
                canRefund: true,
            };
            try {
                await this.process(
                    candidate.id,
                    { gatewayRefundId: update.gatewayRefundId, processedAt: update.occurredAt },
                    access,
                    { issuedVia: 'PROVIDER_DASHBOARD' },
                );
            } catch (error) {
                // An operator pressed Process with the same id at the same
                // moment; theirs won, and the status below still applies.
                if (!(error instanceof AppError && error.statusCode === 409)) throw error;
            }
            await this.deps.refunds.setGatewayStatus({
                id: candidate.id,
                status: update.status,
                failureReason: null,
                at: update.occurredAt,
            });
            this.deps.logger.info(
                { refundRequestId: candidate.id, gatewayRefundId: update.gatewayRefundId },
                'refund issued in the provider dashboard — processed against the approved request',
            );
            return;
        }

        if (update.eventType !== 'refund.created') return; // alert once, not on every update
        const reason = candidate ? 'AMOUNT_MISMATCH' : 'NO_APPROVED_REFUND';
        this.deps.logger.warn(
            {
                orderId: payment.orderId,
                gatewayRefundId: update.gatewayRefundId,
                amountMinor: update.amountMinor,
                approvedRefundId: candidate?.id ?? null,
                reason,
            },
            'refund issued at the provider with no matching approved refund — review',
        );
        await this.deps.audit.record({
            eventType: PAYMENTS_AUDIT_EVENTS.ORDER_REFUND,
            actor: { type: 'SYSTEM', id: null },
            result: 'FAILURE',
            resource: { type: 'Order', id: payment.orderId },
            afterState: {
                gatewayRefundId: update.gatewayRefundId,
                amountMinor: update.amountMinor,
                reason,
                approvedRefundId: candidate?.id ?? null,
            },
            correlationId: update.correlationId,
        });
        await this.deps.eventBus.publish(PAYMENT_EVENTS.REFUND_UNMATCHED, {
            orderId: payment.orderId,
            gatewayRefundId: update.gatewayRefundId,
            amountMinor: update.amountMinor,
            reason,
        });
    }

    // ── Reads ───────────────────────────────────────────────────────────────

    async list(
        query: ListRefundsQuery,
        access: PaymentAccess,
    ): Promise<{ page: number; limit: number; total: number; items: RefundView[] }> {
        const { total, items } = await this.deps.refunds.list({
            ...query,
            scopeFilter: this.scopeFilter(access),
            skip: (query.page - 1) * query.limit,
            take: query.limit,
        });
        return {
            page: query.page,
            limit: query.limit,
            total,
            items: items.map((row) => this.toView(row, access, null)),
        };
    }

    /** Detail: the refund plus its photos with signed URLs. */
    async getById(id: string, access: PaymentAccess): Promise<RefundView> {
        const row = await this.requireInScope(id, access);
        return this.toView(row, access, await this.loadEvidence(row.id));
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    private scopeFilter(access: PaymentAccess): Prisma.RefundRequestWhereInput {
        if (access.scope === PaymentScope.GLOBAL) return {};
        if (access.scope === PaymentScope.ORGANIZATION) {
            return { order: { organizationId: { in: access.organizationIds ?? [] } } };
        }
        // A buyer sees their own refunds — the requests they raised, on their
        // own orders. Not the workflow, which is operator-only by capability.
        return { order: { buyerId: access.userId } };
    }

    private async requireInScope(id: string, access: PaymentAccess): Promise<RefundRow> {
        const { items } = await this.deps.refunds.list({
            page: 1,
            limit: 1,
            scopeFilter: { AND: [this.scopeFilter(access), { id }] },
            skip: 0,
            take: 1,
        });
        const refund = items[0];
        if (!refund) {
            throw AppError.notFound('Refund not found.', PAYMENTS_ERROR_CODES.NOT_FOUND);
        }
        return refund;
    }

    private toView(
        row: RefundRow,
        access: PaymentAccess,
        evidence: RefundEvidenceView[] | null,
    ): RefundView {
        return {
            id: row.id,
            orderId: row.orderId,
            orderLineId: row.orderLineId ?? null,
            quantity: row.quantity ?? null,
            requestedById: row.requestedById,
            reason: row.reason,
            reasonCode: row.reasonCode,
            status: row.status,
            amount: row.amount.toFixed(2),
            currency: row.currency,
            physicalReturnRequired: row.physicalReturnRequired,
            physicalReturnConfirmedAt: row.physicalReturnConfirmedAt?.toISOString() ?? null,
            nfcTagCondition: row.nfcTagCondition,
            approvedById: row.approvedById,
            approvedAt: row.approvedAt?.toISOString() ?? null,
            rejectionReason: row.rejectionReason,
            gatewayRefundId: row.gatewayRefundId,
            gatewayStatus: row.gatewayStatus,
            gatewayFailureReason: row.gatewayFailureReason,
            gatewayStatusAt: row.gatewayStatusAt?.toISOString() ?? null,
            processedAt: row.processedAt?.toISOString() ?? null,
            claimRevokedAt: row.claimRevokedAt?.toISOString() ?? null,
            resaleBlockedUntil: row.resaleBlockedUntil?.toISOString() ?? null,
            createdAt: row.createdAt.toISOString(),
            evidenceCount: evidence?.length ?? row._count?.evidence ?? 0,
            evidence,
            allowedTransitions: REFUND_TRANSITIONS[row.status],
            allowedActions: refundActions(row, access.canRefund),
        };
    }
}
