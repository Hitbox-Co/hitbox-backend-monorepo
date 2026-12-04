import type { Logger } from 'pino';
import { AppError } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import {
    ORDER_EVENTS,
    ORDERS_ERROR_CODES,
    UNIT_ASSIGNABLE_STATUSES,
} from '../constants/orders.constant';
import type {
    AssignByScanDto,
    AssignUnitDto,
    FulfilmentLine,
    FulfilmentQueueQuery,
    FulfilmentUnit,
    OrderFulfilment,
    UnitCandidate,
    UnitCandidatesQuery,
} from '../dto/order-fulfilment.dto';
import type {
    FulfilmentOrderRow,
    OrderFulfilmentRepository,
    ScannedUnitRow,
} from '../repository/order-fulfilment.repository';

/** Who is scanning, and which organizations' orders they may touch. */
export interface FulfilmentCaller {
    userId: string;
    /** null = unrestricted (platform staff). */
    organizationIds: string[] | null;
}

interface OrderFulfilmentServiceDeps {
    fulfilment: OrderFulfilmentRepository;
    eventBus: IEventBus;
    logger: Logger;
}

type LineRow = FulfilmentOrderRow['lines'][number];
type UnitRow = LineRow['units'][number];
type HoldRow = FulfilmentOrderRow['inventoryReservations'][number];

/** One live unit of the order with its line and its hold: what packing works on. */
interface Slot {
    line: LineRow;
    unit: UnitRow;
    hold: HoldRow;
}

/**
 * The order's live units. A unit whose hold is not COMMITTED any more was
 * released (refunded, back in stock) and is no longer part of the parcel.
 */
function slotsOf(row: FulfilmentOrderRow): Slot[] {
    const slots: Slot[] = [];
    for (const line of row.lines) {
        for (const unit of line.units) {
            const hold =
                row.inventoryReservations.find((r) => r.id === unit.reservationId) ??
                row.inventoryReservations.find((r) => r.skuId === unit.skuId);
            if (hold) slots.push({ line, unit, hold });
        }
    }
    return slots;
}

function toUnit(sku: FulfilmentOrderRow['sku']): FulfilmentUnit | null {
    if (!sku) return null;
    return {
        skuId: sku.id,
        skuCode: sku.skuCode,
        serialNumber: sku.serialNumber,
        tagId: sku.tagId,
        variantId: sku.variantId,
    };
}

export function toFulfilment(row: FulfilmentOrderRow): OrderFulfilment {
    const slots = slotsOf(row);
    const unitsAssigned = slots.filter((s) => s.unit.unitAssignedAt !== null).length;
    // Every live unit scanned, and the order says so. An order with no unit rows
    // (it predates them) is read from its own columns, as before.
    const assigned = slots.length > 0 ? unitsAssigned === slots.length && row.unitAssignedAt !== null : row.unitAssignedAt !== null;
    const hold = slots[0]?.hold ?? row.inventoryReservations[0] ?? null;
    const unitState: OrderFulfilment['unitState'] = assigned ? 'ASSIGNED' : hold ? 'PROVISIONAL' : 'NONE';
    const lines: FulfilmentLine[] = row.lines.map((line) => ({
        lineId: line.id,
        position: line.position,
        productId: line.productId,
        productCode: line.drop.groupCode,
        productName: line.drop.name,
        variantId: line.variantId,
        variantLabel: line.variant?.label ?? null,
        variantCode: line.variant?.variantCode ?? null,
        quantity: line.quantity,
        units: slots
            .filter((s) => s.line.id === line.id)
            .map((s) => ({
                unitId: s.unit.id,
                state: s.unit.unitAssignedAt !== null ? ('ASSIGNED' as const) : ('PROVISIONAL' as const),
                unit: toUnit(s.unit.sku)!,
                assignedAt: s.unit.unitAssignedAt?.toISOString() ?? null,
                assignedById: s.unit.unitAssignedById,
            })),
    }));
    return {
        orderId: row.id,
        publicCode: row.publicCode,
        status: row.status,
        productId: row.productId,
        productCode: row.drop.groupCode,
        productName: row.drop.name,
        variantId: row.variantId,
        variantLabel: row.variant?.label ?? null,
        variantCode: row.variant?.variantCode ?? null,
        unitState,
        // The first unit: the confirmed one, else the placeholder hold.
        unit: slots[0] ? toUnit(slots[0].unit.sku) : assigned ? toUnit(row.sku) : toUnit(hold?.sku ?? null),
        unitAssignedAt: row.unitAssignedAt?.toISOString() ?? null,
        unitAssignedById: row.unitAssignedById,
        readyToShip: assigned && row.status === 'PROCESSING',
        unitsTotal: slots.length,
        unitsAssigned,
        lines,
        placedAt: row.placedAt.toISOString(),
    };
}

/**
 * Scan-to-assign at packing — docs/orders/order-unit-assignment-api.md.
 *
 * Checkout holds *a* unit of the variant (a placeholder that guarantees
 * stock). Packing decides *which* physical unit: the packer takes any matching
 * item and scans it, and the order is bound to exactly that tag.
 */
export class OrderFulfilmentService {
    constructor(private readonly deps: OrderFulfilmentServiceDeps) { }

    async queue(
        query: FulfilmentQueueQuery,
        caller: FulfilmentCaller,
    ): Promise<{ page: number; limit: number; total: number; items: OrderFulfilment[] }> {
        const { total, items } = await this.deps.fulfilment.queue(query, caller.organizationIds);
        return { page: query.page, limit: query.limit, total, items: items.map(toFulfilment) };
    }

    async get(orderId: string, caller: FulfilmentCaller): Promise<OrderFulfilment> {
        return toFulfilment(await this.requireInScope(orderId, caller));
    }

    /**
     * The units the packer may scan for this order — exactly the ones a scan
     * would accept: same drop and variant, live, unclaimed, not blocked, tag
     * BOUND, and on no other order or live hold. The unit already held for
     * this order is included and flagged.
     *
     * The list to pick from. Filtering the general unit list on "unclaimed +
     * tagged" is not enough: a unit sold and waiting to be claimed (SHIPPED,
     * DELIVERED) is still unclaimed and tagged, and the scan refuses it.
     */
    async candidates(
        orderId: string,
        query: UnitCandidatesQuery,
        caller: FulfilmentCaller,
    ): Promise<{ page: number; limit: number; total: number; items: UnitCandidate[] }> {
        const order = await this.requireInScope(orderId, caller);
        const slots = this.requireAssignable(order);
        const target = this.targetSlot(slots, query.unitId);
        const { total, items } = await this.deps.fulfilment.candidates({
            productId: target.line.productId,
            variantId: target.line.variantId,
            heldSkuId: target.unit.skuId,
            search: query.search,
            skip: (query.page - 1) * query.limit,
            take: query.limit,
            now: new Date(),
        });
        return {
            page: query.page,
            limit: query.limit,
            total,
            items: items.map((sku) => ({
                skuId: sku.id,
                skuCode: sku.skuCode,
                serialNumber: sku.serialNumber,
                tagId: sku.tagId,
                variantId: sku.variantId,
                // Any unit of the order: scanning one that is already on it just confirms it.
                heldForThisOrder: slots.some((s) => s.unit.skuId === sku.id),
                chipVerifiable: sku.chipVerifiable,
            })),
        };
    }

    /** Order first: the packer opened this order, then scanned an item for it. */
    async assign(orderId: string, dto: AssignUnitDto, caller: FulfilmentCaller): Promise<OrderFulfilment> {
        const order = await this.requireInScope(orderId, caller);
        // A bare serial number is only unique per drop: read it against the target unit's drop.
        const serialProduct =
            dto.serialNumber !== undefined
                ? this.targetSlot(this.requireAssignable(order), dto.unitId).line.productId
                : undefined;
        const unit = await this.deps.fulfilment.findUnit({
            ...(dto.tagId !== undefined && { tagId: dto.tagId }),
            ...(dto.skuCode !== undefined && { skuCode: dto.skuCode }),
            ...(dto.serialNumber !== undefined && serialProduct !== undefined && { serialNumber: dto.serialNumber, productId: serialProduct }),
        });
        return this.assignUnit(order, unit, dto.replace, dto.unitId, caller);
    }

    /**
     * Scan first: the packer scans an item and the server picks the order —
     * the oldest one waiting for exactly that drop and variant.
     */
    async assignByScan(
        dto: AssignByScanDto,
        caller: FulfilmentCaller,
    ): Promise<OrderFulfilment> {
        const unit = await this.deps.fulfilment.findUnit({
            ...(dto.tagId !== undefined && { tagId: dto.tagId }),
            ...(dto.skuCode !== undefined && { skuCode: dto.skuCode }),
        });
        if (!unit) throw this.unitNotFound();

        const waiting = await this.deps.fulfilment.findOldestWaiting({
            productId: unit.productId,
            variantId: unit.variantId,
            organizationIds: caller.organizationIds,
        });
        if (!waiting) {
            throw AppError.notFound(
                `No paid order is waiting for this item (${unit.skuCode}). Put it back on the shelf.`,
                ORDERS_ERROR_CODES.NO_WAITING_ORDER,
            );
        }
        const order = await this.requireInScope(waiting.id, caller);
        return this.assignUnit(order, unit, false, undefined, caller);
    }

    // ── The rules ───────────────────────────────────────────────────────────

    private async assignUnit(
        order: FulfilmentOrderRow,
        unit: ScannedUnitRow | null,
        replace: boolean,
        unitId: string | undefined,
        caller: FulfilmentCaller,
    ): Promise<OrderFulfilment> {
        const slots = this.requireAssignable(order);
        if (!unit) throw this.unitNotFound();

        // Which unit of the order is this scan for?
        const target = this.pickSlot(slots, unit, replace, unitId);
        if (target === 'ALREADY_CONFIRMED') return toFulfilment(order);
        const hold = target.hold;
        const previouslyAssigned = target.unit.unitAssignedAt !== null;

        // Shippable?
        const problem = unshippableReason(unit);
        if (problem) {
            throw AppError.badRequest(
                `${unit.skuCode} can't be shipped: ${problem}. Set it aside and scan another.`,
                ORDERS_ERROR_CODES.UNIT_UNAVAILABLE,
                { skuCode: unit.skuCode },
            );
        }

        // Free? Asked here so the refusal can say who has the unit; the swap
        // transaction checks again under the lock and stays the authority. A unit
        // already held for THIS order (any of its units) is not asked about.
        const now = new Date();
        if (unit.id !== hold.skuId && !slots.some((s) => s.unit.skuId === unit.id)) {
            const holder = await this.deps.fulfilment.unitHolder(unit.id, now);
            if (holder) {
                const on = holder.orderPublicCode ?? holder.orderId ?? 'another order';
                const status = holder.orderStatus ? ` (${holder.orderStatus})` : '';
                throw AppError.conflict(
                    holder.reason === 'SOLD'
                        ? `${unit.skuCode} is already sold: it is the unit of order ${on}${status}.`
                        : `${unit.skuCode} is held for order ${on}${status}.`,
                    ORDERS_ERROR_CODES.UNIT_UNAVAILABLE,
                    {
                        skuCode: unit.skuCode,
                        reason: holder.reason,
                        orderId: holder.orderId,
                        orderPublicCode: holder.orderPublicCode,
                        orderStatus: holder.orderStatus,
                    },
                );
            }
        }

        const { statusChanged, allAssigned } = await this.deps.fulfilment.assign({
            orderId: order.id,
            unitId: target.unit.id,
            reservationId: hold.id,
            fromSkuId: target.unit.skuId,
            toSkuId: unit.id,
            expectedStatus: order.status,
            actorId: caller.userId,
            now,
        });

        await this.deps.eventBus.publish(ORDER_EVENTS.UNIT_ASSIGNED, {
            orderId: order.id,
            orderLineId: target.line.id,
            unitId: target.unit.id,
            skuId: unit.id,
            skuCode: unit.skuCode,
            previousSkuId: target.unit.skuId === unit.id ? null : target.unit.skuId,
            replaced: previouslyAssigned,
            allAssigned,
            actorId: caller.userId,
        });
        if (statusChanged) {
            await this.deps.eventBus.publish(ORDER_EVENTS.STATUS_CHANGED, {
                orderId: order.id,
                from: order.status,
                to: 'PROCESSING',
                actorId: caller.userId,
                reason: 'Every unit scanned and assigned at packing',
            });
        }
        this.deps.logger.info(
            { orderId: order.id, unitId: target.unit.id, skuId: unit.id, from: target.unit.skuId, allAssigned, actorId: caller.userId },
            'order unit assigned',
        );

        return toFulfilment((await this.deps.fulfilment.findOrder(order.id))!);
    }

    /**
     * Chooses the unit of the order a scan goes to.
     *
     *  - An item already on the order is its own unit: scanning it again is a
     *    no-op once confirmed, or the confirmation if it is still the placeholder.
     *  - Otherwise the item must fit a unit (same drop; same variant when the line
     *    has one). The first such unit still waiting takes it; when all are
     *    assigned, only `replace` may swap one (the one named by `unitId`, else
     *    the first that fits).
     */
    private pickSlot(
        slots: Slot[],
        unit: ScannedUnitRow,
        replace: boolean,
        unitId: string | undefined,
    ): Slot | 'ALREADY_CONFIRMED' {
        const named = unitId !== undefined ? this.targetSlot(slots, unitId) : null;

        const own = slots.find((s) => s.unit.skuId === unit.id);
        if (own && (named === null || named.unit.id === own.unit.id)) {
            return own.unit.unitAssignedAt !== null ? 'ALREADY_CONFIRMED' : own;
        }

        const fits = (s: Slot) =>
            unit.productId === s.line.productId && (s.line.variantId === null || unit.variantId === s.line.variantId);
        const pool = named ? [named] : slots;
        const matching = pool.filter(fits);
        if (matching.length === 0) {
            const expected = (named ?? slots[0])!;
            throw AppError.badRequest(
                `Wrong item: this order is for ${expected.line.variant?.label ?? expected.line.drop.name}, ` +
                `and the scanned unit (${unit.skuCode}) is not.`,
                ORDERS_ERROR_CODES.WRONG_ITEM,
                {
                    expected: { productId: expected.line.productId, variantId: expected.line.variantId },
                    scanned: { productId: unit.productId, variantId: unit.variantId, skuCode: unit.skuCode },
                },
            );
        }
        const waiting = matching.find((s) => s.unit.unitAssignedAt === null);
        if (waiting) return waiting;
        const assignedOne = matching[0]!;
        if (!replace) {
            throw AppError.conflict(
                `This order already has ${assignedOne.unit.sku.skuCode} assigned. ` +
                'Send replace: true to swap it for the one you scanned.',
                ORDERS_ERROR_CODES.UNIT_ALREADY_ASSIGNED,
                { assignedSkuCode: assignedOne.unit.sku.skuCode },
            );
        }
        return assignedOne;
    }

    /** The named unit of the order, else the first still waiting, else the first. */
    private targetSlot(slots: Slot[], unitId: string | undefined): Slot {
        if (unitId !== undefined) {
            const found = slots.find((s) => s.unit.id === unitId);
            if (!found) {
                throw AppError.notFound('That unit is not on this order.', ORDERS_ERROR_CODES.UNIT_NOT_FOUND);
            }
            return found;
        }
        return slots.find((s) => s.unit.unitAssignedAt === null) ?? slots[0]!;
    }

    /** The order can take units: PAID or PROCESSING, and holding stock. Returns its live units. */
    private requireAssignable(order: FulfilmentOrderRow): Slot[] {
        if (!(UNIT_ASSIGNABLE_STATUSES as readonly string[]).includes(order.status)) {
            throw AppError.badRequest(
                `A unit can be assigned only to a PAID or PROCESSING order; this one is ${order.status}.`,
                ORDERS_ERROR_CODES.NOT_ASSIGNABLE,
                { status: order.status },
            );
        }
        const slots = slotsOf(order);
        if (slots.length === 0) {
            throw AppError.badRequest(
                'This order holds no stock, so there is nothing to assign a unit to.',
                ORDERS_ERROR_CODES.NOT_ASSIGNABLE,
            );
        }
        return slots;
    }

    /** Missing and out-of-scope look the same (404), so ids can't be probed. */
    private async requireInScope(orderId: string, caller: FulfilmentCaller): Promise<FulfilmentOrderRow> {
        const order = await this.deps.fulfilment.findOrder(orderId);
        const visible =
            order !== null &&
            (caller.organizationIds === null ||
                (order.organizationId !== null && caller.organizationIds.includes(order.organizationId)));
        if (!visible) throw AppError.notFound('Order not found.', ORDERS_ERROR_CODES.NOT_FOUND);
        return order;
    }

    private unitNotFound(): AppError {
        return AppError.notFound(
            'No unit matches that scan. Check the tag or code and try again.',
            ORDERS_ERROR_CODES.UNIT_NOT_FOUND,
        );
    }
}

/**
 * Why a physical unit must not go into a parcel, or null if it may.
 * Availability (sold / held elsewhere) is checked inside the transaction.
 */
export function unshippableReason(unit: ScannedUnitRow): string | null {
    if (unit.archivedAt !== null) return 'it is archived';
    if (!unit.isActive) return 'it is deactivated';
    if (unit.claimedStatus !== 'UNCLAIMED') return 'it has already been claimed by a buyer';
    if (unit.resaleBlocked) return 'it is blocked';
    if (!unit.tagId) return 'it has no NFC tag bound, so the buyer could never claim it';
    if (unit.tagLifecycleState !== 'BOUND') return `its tag is ${unit.tagLifecycleState}, not BOUND`;
    return null;
}
