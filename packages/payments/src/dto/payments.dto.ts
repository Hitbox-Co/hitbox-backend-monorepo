import { z } from 'zod';
import {
    PAYMENTS_DEFAULT_LIMIT,
    PAYMENTS_MAX_LIMIT,
    RETURN_EVIDENCE_MAX_PHOTOS,
} from '../constants/payments.constant';

/**
 * Basket limits, mirrored from the orders module (`ORDER_MAX_LINES`,
 * `ORDER_LINE_MAX_QUANTITY`). Payments does not import orders, so the numbers
 * live in both and orders' own check is the authority.
 */
const ORDER_MAX_LINES = 10;
const ORDER_LINE_MAX_QUANTITY = 5;

/** Money crosses the wire as a string, in and out. See finance's DTO note. */
const money = z
    .string()
    .regex(/^\d{1,10}(\.\d{1,2})?$/, 'Must be an amount with at most 2 decimal places.');

const uuid = z.string().uuid();

const pagination = {
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(PAYMENTS_MAX_LIMIT).default(PAYMENTS_DEFAULT_LIMIT),
};

// ── Checkout ────────────────────────────────────────────────────────────────

/** One line of a basket: a drop, optionally a variant, and how many units. */
const basketLineSchema = z.object({
    productId: uuid,
    variantId: uuid.optional(),
    /**
     * Units of this line. Each unit is its own serialized piece, so "3" means
     * three distinct numbered items, reserved together or not at all.
     */
    quantity: z.coerce.number().int().min(1).max(ORDER_LINE_MAX_QUANTITY).default(1),
    /**
     * Box (group drop) only: the variant picked for each part that has
     * variants, e.g. the T-shirt's size. `quantity` is then the number of boxes.
     * docs/products/group-drops.md.
     */
    parts: z
        .array(z.object({ productId: uuid, variantId: uuid }).strict())
        .max(10)
        .optional(),
});

/**
 * What to buy: `items` (one or more lines), or the single-product shape the
 * app has always sent (`productId`, `variantId`, `quantity`), which is read as
 * one line. App builds that predate multi-item orders keep working unchanged.
 */
const basketFields = {
    items: z.array(basketLineSchema).min(1).max(ORDER_MAX_LINES).optional(),
    productId: uuid.optional(),
    variantId: uuid.optional(),
    quantity: z.coerce.number().int().min(1).max(ORDER_LINE_MAX_QUANTITY).optional(),
};

/** Exactly one of `items` or `productId` must say what is being bought. */
const hasBasket = (v: { items?: unknown; productId?: unknown }) =>
    (v.items !== undefined) !== (v.productId !== undefined);
const BASKET_MESSAGE = 'Send either `items` (one or more lines) or a single `productId`, not both.';

/** The lines of a validated checkout/quote body, whichever shape it came in. */
export function basketLinesOf(dto: {
    items?: {
        productId: string;
        variantId?: string | undefined;
        quantity: number;
        parts?: { productId: string; variantId: string }[] | undefined;
    }[] | undefined;
    productId?: string | undefined;
    variantId?: string | undefined;
    quantity?: number | undefined;
}): {
    productId: string;
    variantId: string | null;
    quantity: number;
    parts?: { productId: string; variantId: string }[];
}[] {
    if (dto.items) {
        return dto.items.map((l) => ({
            productId: l.productId,
            variantId: l.variantId ?? null,
            quantity: l.quantity,
            ...(l.parts && l.parts.length > 0 ? { parts: l.parts } : {}),
        }));
    }
    return [{ productId: dto.productId as string, variantId: dto.variantId ?? null, quantity: dto.quantity ?? 1 }];
}

export const checkoutSchema = z
    .object({
        ...basketFields,
        marketId: uuid.optional(),
        /**
         * Required, and required to be `true`. The drop's terms are the evidence
         * HitBox has in a dispute, and `Order.termsAcceptedAt` is only meaningful
         * if it cannot be set without the buyer actually saying yes.
         */
        termsAccepted: z.literal(true),
        shippingAddressId: uuid.optional(),
        billingAddressId: uuid.optional(),
        /** A coupon code. Validated server-side; an amount is never taken from the client. */
        couponCode: z.string().trim().min(1).max(64).optional(),
        /** Chosen provider. Only STRIPE exists today; the column is an enum. */
        gateway: z.enum(['STRIPE']).default('STRIPE'),
    })
    .refine(hasBasket, { message: BASKET_MESSAGE, path: ['items'] });
export type CheckoutDto = z.infer<typeof checkoutSchema>;

// ── Checkout quote ──────────────────────────────────────────────────────────

/** The checkout body without the parts that only matter when paying. */
export const checkoutQuoteSchema = z
    .object({
        ...basketFields,
        marketId: uuid.optional(),
        shippingAddressId: uuid.optional(),
        billingAddressId: uuid.optional(),
        /** A coupon code. Validated server-side; an amount is never taken from the client. */
        couponCode: z.string().trim().min(1).max(64).optional(),
    })
    .refine(hasBasket, { message: BASKET_MESSAGE, path: ['items'] });
export type CheckoutQuoteDto = z.infer<typeof checkoutQuoteSchema>;

/** One priced line of a quote. */
export interface CheckoutQuoteLineView {
    productId: string;
    variantId: string | null;
    quantity: number;
    /** The sticker price of one unit; tax is inside it. */
    unitPrice: string;
    /** unitPrice × quantity, tax included. */
    lineSubtotal: string;
    taxType: 'GST' | 'SALES_TAX' | 'EXEMPT' | null;
    taxRate: string;
    /** The part of this line's price that is tax. */
    taxAmount: string;
    shippingAmount: string;
    /** Off this line by a coupon or automatic offer (waived shipping included). "0.00" when none. */
    discountAmount: string;
    /** What this line adds to the charge: lineSubtotal + shippingAmount - discountAmount. */
    lineTotal: string;
    availability: 'IN_STOCK' | 'SOLD_OUT' | 'NOT_ON_SALE';
    unavailableReason: 'NOT_PUBLISHED' | 'NOT_OPEN_YET' | 'CLOSED' | 'SOLD_OUT' | null;
    /**
     * Box only (null otherwise): how the box price splits across its parts, as the
     * order will freeze it. Tax on a box is the sum of each part's own tax.
     */
    parts: { productId: string; variantId: string | null; quantity: number; subtotal: string }[] | null;
}

/**
 * What the app shows before paying. Money and rates are strings.
 *
 * The top-level price fields describe the FIRST line, exactly as they did
 * before multi-item orders, so builds that read them keep working. The whole
 * basket is `lines` and `totals`.
 */
export interface CheckoutQuoteView {
    productId: string;
    variantId: string | null;
    marketId: string | null;
    currency: string;
    /** The sticker price; tax is inside it. */
    unitPrice: string;
    /** The price without tax. */
    subtotal: string;
    taxType: 'GST' | 'SALES_TAX' | 'EXEMPT' | null;
    taxRate: string;
    /** The part of the price that is tax. */
    taxAmount: string;
    shippingAmount: string;
    /** What the card is charged: subtotal + taxAmount + shippingAmount. */
    totalAmount: string;
    availability: 'IN_STOCK' | 'SOLD_OUT' | 'NOT_ON_SALE';
    unavailableReason: 'NOT_PUBLISHED' | 'NOT_OPEN_YET' | 'CLOSED' | 'SOLD_OUT' | null;
    /** True when checkout will refuse without a billing address. */
    billingAddressRequired: boolean;
    /** The offers applied, or null when none. Present only so the app can show what was taken off and why. */
    discount: {
        couponCode: string | null;
        applied: { campaignKey: string; couponCode: string | null; type: string; amount: string }[];
        totalAmount: string;
    } | null;
    /** Every line, priced. */
    lines: CheckoutQuoteLineView[];
    /** The basket as a whole: what the single PaymentIntent will charge. */
    totals: {
        /** Sum of the lines' tax-inclusive prices. */
        subtotal: string;
        /** Tax contained in the subtotal. */
        taxAmount: string;
        shippingAmount: string;
        discountAmount: string;
        /** subtotal + shipping − discount. The card is charged this. */
        totalAmount: string;
    };
}

// ── Payment transactions ────────────────────────────────────────────────────

export const listPaymentsQuerySchema = z.object({
    ...pagination,
    orderId: uuid.optional(),
    status: z
        .enum(['INITIATED', 'PENDING', 'SUCCEEDED', 'FAILED', 'NEEDS_REVIEW'])
        .optional(),
    gateway: z.enum(['STRIPE']).optional(),
    needsReview: z
        .union([z.literal('true'), z.literal('false')])
        .transform((value) => value === 'true')
        .optional(),
    currency: z.enum(['USD', 'INR', 'GBP']).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
});
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;

export const reviewPaymentSchema = z.object({
    decision: z.enum(['APPROVE', 'REJECT']),
    note: z.string().min(1).max(500),
});
export type ReviewPaymentDto = z.infer<typeof reviewPaymentSchema>;

// ── Gateway configuration ───────────────────────────────────────────────────

export const createGatewayConfigSchema = z
    .object({
        scope: z.enum(['PLATFORM', 'ORGANIZATION', 'DROP']),
        organizationId: uuid.optional(),
        gateway: z.enum(['STRIPE']),
        isDefault: z.boolean().default(false),
        /**
         * A pointer into the secrets manager, never a key. Rejected if it
         * looks like an actual credential — a `sk_live_…` in this column is a
         * secret in a database backup, and the mistake is easy enough to make
         * that it is worth refusing outright.
         */
        credentialsRef: z
            .string()
            .min(1)
            .max(200)
            .refine(
                (value) => !/^(sk_|rk_|pk_live|whsec_)/.test(value),
                'This looks like an API key. Store the key in the secrets manager and put its reference here.',
            ),
        status: z.enum(['ACTIVE', 'INACTIVE']).default('ACTIVE'),
    })
    .refine((dto) => dto.scope !== 'ORGANIZATION' || Boolean(dto.organizationId), {
        message: 'An organization-scoped configuration must name its organization.',
        path: ['organizationId'],
    });
export type CreateGatewayConfigDto = z.infer<typeof createGatewayConfigSchema>;

export const updateGatewayConfigSchema = z.object({
    isDefault: z.boolean().optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
    credentialsRef: z.string().min(1).max(200).optional(),
});
export type UpdateGatewayConfigDto = z.infer<typeof updateGatewayConfigSchema>;

export const listGatewayConfigsQuerySchema = z.object({
    ...pagination,
    scope: z.enum(['PLATFORM', 'ORGANIZATION', 'DROP']).optional(),
    organizationId: uuid.optional(),
    status: z.enum(['ACTIVE', 'INACTIVE']).optional(),
});
export type ListGatewayConfigsQuery = z.infer<typeof listGatewayConfigsQuerySchema>;

// ── Refunds ─────────────────────────────────────────────────────────────────

export const requestRefundSchema = z.object({
    orderId: uuid,
    reasonCode: z.enum([
        'DEFECTIVE_ITEM',
        'DEFECTIVE_TAG',
        'NOT_AS_DESCRIBED',
        'NOT_DELIVERED',
        'DUPLICATE_CHARGE',
        'BUYER_CHANGED_MIND',
        'FRAUDULENT_CHARGE',
        'OTHER',
    ]),
    /**
     * The buyer's description of the problem. On a buyer-placed return
     * (`physicalReturnRequired: true`) the service additionally requires
     * RETURN_DESCRIPTION_MIN_LENGTH characters after trimming — checked there
     * rather than here because it depends on who is asking.
     */
    reason: z.string().trim().min(1).max(1000),
    /**
     * The order line to refund. Required when the order has more than one line
     * (a refund is always against one line); optional, meaning the only line,
     * when it has one.
     */
    orderLineId: uuid.optional(),
    /**
     * How many of that line's units are coming back (1 to 5). Leave out to mean all
     * of them when the whole line is refunded or a return is confirmed, and none for
     * a goodwill refund of part of the price.
     */
    quantity: z.coerce.number().int().min(1).max(ORDER_LINE_MAX_QUANTITY).optional(),
    /**
     * Defaults to what is still refundable on the line (its total minus refunds
     * already paid), and never more than is left on the order.
     */
    amount: money.optional(),
    /** Digital-only orders skip the AWAITING_RETURN hold. */
    physicalReturnRequired: z.boolean().default(true),
    /**
     * Photos of the item, from `POST /refunds/evidence/upload-url`, in display
     * order. Required (at least one) when the buyer places a physical return;
     * optional otherwise. Each must have been uploaded by the caller, for this
     * order, and actually PUT to storage.
     */
    evidenceAssetIds: z
        .array(uuid)
        .max(RETURN_EVIDENCE_MAX_PHOTOS, `At most ${RETURN_EVIDENCE_MAX_PHOTOS} photos.`)
        .refine((ids) => new Set(ids).size === ids.length, 'The same photo is listed twice.')
        .default([]),
});
export type RequestRefundDto = z.infer<typeof requestRefundSchema>;

/**
 * `POST /refunds/evidence/upload-url` — one photo per call. MIME and size
 * rules are media's (`ALLOWED_MIME_TYPES.RETURN_EVIDENCE`, 15 MB) and are
 * enforced there; this only shapes the request.
 */
export const returnEvidenceUploadSchema = z.object({
    orderId: uuid,
    fileName: z.string().min(1).max(255),
    mimeType: z.string().min(1).max(255),
    /** `file.size`. Bound into the signature — S3 rejects any other length. */
    sizeBytes: z.coerce.number().int().positive(),
});
export type ReturnEvidenceUploadDto = z.infer<typeof returnEvidenceUploadSchema>;

export const confirmReturnSchema = z.object({
    nfcTagCondition: z.enum(['INTACT', 'DAMAGED', 'MISSING', 'TAMPERED']),
    note: z.string().max(1000).optional(),
    receivedAt: z.coerce.date().optional(),
});
export type ConfirmReturnDto = z.infer<typeof confirmReturnSchema>;

export const approveRefundSchema = z.object({
    note: z.string().max(1000).optional(),
    /**
     * Approve without the item back. Requires an explicit override and a
     * reason: it is a real decision (a lost shipment, a goodwill refund), and
     * it should be visible as one in the audit trail rather than indistinguish-
     * able from a normal approval.
     */
    overridePhysicalReturn: z.boolean().default(false),
    overrideReason: z.string().max(500).optional(),
}).refine(
    (dto) => !dto.overridePhysicalReturn || Boolean(dto.overrideReason),
    { message: 'Overriding the physical-return requirement needs a reason.', path: ['overrideReason'] },
);
export type ApproveRefundDto = z.infer<typeof approveRefundSchema>;

export const rejectRefundSchema = z.object({
    rejectionReason: z.string().min(1).max(1000),
});
export type RejectRefundDto = z.infer<typeof rejectRefundSchema>;

export const processRefundSchema = z.object({
    /**
     * The provider's refund id. Supplied by the operator on a deployment with
     * no gateway adapter wired, filled in by the adapter otherwise.
     */
    gatewayRefundId: z.string().min(1).max(200).optional(),
    processedAt: z.coerce.date().optional(),
});
export type ProcessRefundDto = z.infer<typeof processRefundSchema>;

export const listRefundsQuerySchema = z.object({
    ...pagination,
    orderId: uuid.optional(),
    status: z
        .enum(['REQUESTED', 'AWAITING_RETURN', 'APPROVED', 'PROCESSED', 'REJECTED'])
        .optional(),
    reasonCode: z
        .enum([
            'DEFECTIVE_ITEM',
            'DEFECTIVE_TAG',
            'NOT_AS_DESCRIBED',
            'NOT_DELIVERED',
            'DUPLICATE_CHARGE',
            'BUYER_CHANGED_MIND',
            'FRAUDULENT_CHARGE',
            'OTHER',
        ])
        .optional(),
    /** `FAILED` is the "refunds that did not reach the buyer" queue. */
    gatewayStatus: z.enum(['PENDING', 'SUCCEEDED', 'FAILED', 'CANCELED']).optional(),
    from: z.coerce.date().optional(),
    to: z.coerce.date().optional(),
});
export type ListRefundsQuery = z.infer<typeof listRefundsQuerySchema>;

// ── Disputes ────────────────────────────────────────────────────────────────

export const openDisputeSchema = z.object({
    orderId: uuid,
    paymentTransactionId: uuid.optional(),
    gateway: z.enum(['STRIPE']).default('STRIPE'),
    gatewayCaseRef: z.string().min(1).max(200).optional(),
    reasonCode: z.enum([
        'FRAUDULENT',
        'PRODUCT_NOT_RECEIVED',
        'PRODUCT_UNACCEPTABLE',
        'DUPLICATE',
        'SUBSCRIPTION_CANCELED',
        'CREDIT_NOT_PROCESSED',
        'UNRECOGNIZED',
        'OTHER',
    ]),
    reason: z.string().max(1000).optional(),
    amount: money,
    currency: z.enum(['USD', 'INR', 'GBP']),
    feeAmount: money.optional(),
    evidenceDueBy: z.coerce.date().optional(),
});
export type OpenDisputeDto = z.infer<typeof openDisputeSchema>;

export const submitEvidenceSchema = z.object({
    evidence: z.record(z.unknown()),
    note: z.string().max(1000).optional(),
});
export type SubmitEvidenceDto = z.infer<typeof submitEvidenceSchema>;

export const resolveDisputeSchema = z.object({
    outcome: z.enum(['WON', 'LOST', 'ACCEPTED', 'WITHDRAWN']),
    resolutionNote: z.string().min(1).max(1000),
    /** The fee the network kept regardless of outcome, if any. */
    feeAmount: money.optional(),
});
export type ResolveDisputeDto = z.infer<typeof resolveDisputeSchema>;

export const listDisputesQuerySchema = z.object({
    ...pagination,
    orderId: uuid.optional(),
    status: z
        .enum([
            'OPEN',
            'UNDER_REVIEW',
            'EVIDENCE_SUBMITTED',
            'WON',
            'LOST',
            'ACCEPTED',
            'WITHDRAWN',
        ])
        .optional(),
    /** Cases whose evidence deadline falls before this — the "act now" queue. */
    dueBefore: z.coerce.date().optional(),
});
export type ListDisputesQuery = z.infer<typeof listDisputesQuerySchema>;

// ── Webhooks ────────────────────────────────────────────────────────────────

export const listWebhookEventsQuerySchema = z.object({
    ...pagination,
    provider: z.enum(['STRIPE']).optional(),
    eventType: z.string().max(100).optional(),
    /** Deliveries that failed processing — the replay queue. */
    unprocessedOnly: z
        .union([z.literal('true'), z.literal('false')])
        .transform((value) => value === 'true')
        .optional(),
});
export type ListWebhookEventsQuery = z.infer<typeof listWebhookEventsQuerySchema>;

// ── Response shapes ─────────────────────────────────────────────────────────

export interface CheckoutView {
    orderId: string;
    paymentTransactionId: string;
    /** The first held unit, for builds that predate multi-item orders. */
    skuId: string;
    /** The first hold, ditto. */
    reservationId: string;
    reservationExpiresAt: string;
    /** The one amount the single PaymentIntent charges: the order's grand total. */
    amount: string;
    currency: string;
    gateway: string;
    /** How many lines the order has. */
    lineCount: number;
    /** Every unit held for the order, with the line it is for. */
    holds: { reservationId: string; skuId: string; orderLineId: string | null }[];
    status: string;
    /** Opaque token the client completes the payment with; null with no adapter. */
    clientToken: string | null;
    gatewayRef: string | null;
}

export interface PaymentTransactionView {
    id: string;
    orderId: string;
    gateway: string;
    gatewayRef: string | null;
    status: string;
    amount: string;
    currency: string;
    needsReview: boolean;
    reviewedById: string | null;
    reviewedAt: string | null;
    reviewNote: string | null;
    failureReason: string | null;
    settledAt: string | null;
    createdAt: string;
}

export interface GatewayConfigView {
    id: string;
    scope: string;
    organizationId: string | null;
    gateway: string;
    isDefault: boolean;
    /** Never the credential itself — see the DTO's refusal above. */
    credentialsRef: string;
    status: string;
    createdAt: string;
    updatedAt: string;
}

export interface RefundView {
    id: string;
    orderId: string;
    /** The line this refund is for. Null only on a refund that predates order lines. */
    orderLineId: string | null;
    /** Units this refund takes back; null = decided by the rules (see `quantity` on the request). */
    quantity: number | null;
    requestedById: string;
    reason: string;
    reasonCode: string;
    status: string;
    amount: string;
    currency: string;
    physicalReturnRequired: boolean;
    physicalReturnConfirmedAt: string | null;
    nfcTagCondition: string | null;
    approvedById: string | null;
    approvedAt: string | null;
    rejectionReason: string | null;
    gatewayRefundId: string | null;
    /**
     * The provider's view of the money: PENDING → SUCCEEDED normally. FAILED /
     * CANCELED on a PROCESSED refund means the buyer did NOT get the money
     * back — show it loudly. Null when the provider has not reported yet.
     */
    gatewayStatus: string | null;
    gatewayFailureReason: string | null;
    gatewayStatusAt: string | null;
    processedAt: string | null;
    claimRevokedAt: string | null;
    resaleBlockedUntil: string | null;
    createdAt: string;
    /** How many photos the buyer attached. Present on list and detail. */
    evidenceCount: number;
    /**
     * The photos themselves, with 5-minute signed URLs. Detail responses only
     * (`GET …/refunds/:id`, and every write that returns the refund); `null`
     * on list rows, where minting a URL per photo per row would be wasted —
     * open the detail to see them.
     */
    evidence: RefundEvidenceView[] | null;
    /** What this request may do next, so the UI enables the right buttons. */
    allowedTransitions: string[];
    /**
     * The actions the CALLER may take on it right now — CONFIRM_RETURN,
     * APPROVE, APPROVE_WITH_OVERRIDE, REJECT, PROCESS. Empty without the
     * refund grant. Prefer this over `allowedTransitions` for buttons.
     */
    allowedActions: string[];
}

export interface RefundEvidenceView {
    assetId: string;
    position: number;
    /** Null only when this deployment has no media storage to ask. */
    fileName: string | null;
    mimeType: string | null;
    sizeBytes: number | null;
    /**
     * Signed GET, valid for `expiresIn` seconds. Null when the photo cannot be
     * served (archived, failed a scan, or no storage on this deployment) —
     * show a placeholder, the photo still counts as attached.
     */
    url: string | null;
    expiresIn: number | null;
    attachedAt: string;
}

export interface ReturnEvidenceUploadView {
    assetId: string;
    /** PUT the file here, with exactly `requiredHeaders`. */
    uploadUrl: string;
    expiresIn: number;
    requiredHeaders: { 'Content-Type': string };
}

export interface DisputeView {
    id: string;
    orderId: string;
    paymentTransactionId: string | null;
    gateway: string;
    gatewayCaseRef: string | null;
    reasonCode: string;
    reason: string | null;
    status: string;
    amount: string;
    currency: string;
    feeAmount: string | null;
    evidenceDueBy: string | null;
    evidenceSubmittedAt: string | null;
    resolvedById: string | null;
    resolvedAt: string | null;
    resolutionNote: string | null;
    openedAt: string;
}

export interface WebhookEventView {
    id: string;
    provider: string;
    eventType: string;
    signatureVerified: boolean;
    processedAt: string | null;
    processingError: string | null;
    receivedAt: string;
}
