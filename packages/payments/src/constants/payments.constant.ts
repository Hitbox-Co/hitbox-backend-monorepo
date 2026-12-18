export const PAYMENTS_MODULE = 'payments' as const;

export const PAYMENTS_ERROR_CODES = {
    NOT_FOUND: 'PAYMENTS_NOT_FOUND',
    FORBIDDEN: 'PAYMENTS_FORBIDDEN',
    /** The drop is not buyable: not active, sold out, or age-gated. */
    NOT_PURCHASABLE: 'PAYMENTS_NOT_PURCHASABLE',
    /** No unreserved unit is left to hold. */
    OUT_OF_STOCK: 'PAYMENTS_OUT_OF_STOCK',
    /** More than one line or unit was sent while multi-item checkout is switched off. */
    MULTI_ITEM_DISABLED: 'PAYMENTS_MULTI_ITEM_DISABLED',
    /** The order has several lines and the refund did not say which one. */
    ORDER_LINE_REQUIRED: 'PAYMENTS_ORDER_LINE_REQUIRED',
    /** The named line is not on this order. */
    ORDER_LINE_NOT_FOUND: 'PAYMENTS_ORDER_LINE_NOT_FOUND',
    /** The refund names more units than the line has. */
    REFUND_QUANTITY_INVALID: 'PAYMENTS_REFUND_QUANTITY_INVALID',
    /** The refund amount is zero, or nothing is left to refund on the line. */
    REFUND_AMOUNT_INVALID: 'PAYMENTS_REFUND_AMOUNT_INVALID',
    /** No price is configured for the buyer's market. */
    NO_PRICE: 'PAYMENTS_NO_PRICE',
    /** Resuming payment on an order that is not awaiting payment. */
    ORDER_NOT_PAYABLE: 'PAYMENTS_ORDER_NOT_PAYABLE',
    /** The hold expired before payment settled. */
    RESERVATION_EXPIRED: 'PAYMENTS_RESERVATION_EXPIRED',
    /** Webhook signature missing, malformed, or wrong. */
    INVALID_SIGNATURE: 'PAYMENTS_INVALID_SIGNATURE',
    /** No gateway configuration is active for this scope. */
    NO_GATEWAY: 'PAYMENTS_NO_GATEWAY',
    /** The transition the caller asked for is not reachable from here. */
    INVALID_TRANSITION: 'PAYMENTS_INVALID_TRANSITION',
    /** A refund was asked for on an order that cannot be refunded. */
    NOT_REFUNDABLE: 'PAYMENTS_NOT_REFUNDABLE',
    /** Money cannot move until the physical item is back. */
    RETURN_NOT_CONFIRMED: 'PAYMENTS_RETURN_NOT_CONFIRMED',
    /** The refund amount exceeds what was actually captured. */
    AMOUNT_EXCEEDS_CAPTURE: 'PAYMENTS_AMOUNT_EXCEEDS_CAPTURE',
    /** No payment provider adapter is wired on this deployment. */
    GATEWAY_UNAVAILABLE: 'PAYMENTS_GATEWAY_UNAVAILABLE',
    /** The provider answered and refused (already refunded, unknown charge…). */
    GATEWAY_REJECTED: 'PAYMENTS_GATEWAY_REJECTED',
    /** The provider could not be reached, or failed on its side. Safe to retry. */
    GATEWAY_UNREACHABLE: 'PAYMENTS_GATEWAY_UNREACHABLE',
    /** A buyer placing a return must attach at least one photo. */
    RETURN_EVIDENCE_REQUIRED: 'PAYMENTS_RETURN_EVIDENCE_REQUIRED',
    /** A buyer placing a return must describe the problem properly. */
    RETURN_DESCRIPTION_TOO_SHORT: 'PAYMENTS_RETURN_DESCRIPTION_TOO_SHORT',
    /** One or more attached photos cannot be used; `details.problems` says why. */
    RETURN_EVIDENCE_INVALID: 'PAYMENTS_RETURN_EVIDENCE_INVALID',
    /** No media bucket on this deployment, so photos cannot be taken. */
    EVIDENCE_STORAGE_UNAVAILABLE: 'PAYMENTS_EVIDENCE_STORAGE_UNAVAILABLE',
    /** More than RETURN_WINDOW_DAYS since delivery: no return, and no buyer refund. */
    RETURN_WINDOW_CLOSED: 'PAYMENTS_RETURN_WINDOW_CLOSED',
    /** The sale is taxed and the buyer sent no billing address to say where. */
    BILLING_ADDRESS_REQUIRED: 'PAYMENTS_BILLING_ADDRESS_REQUIRED',
} as const;

/** Per-user request budget for POST /checkout/quote, per minute. */
export const QUOTE_RATE_LIMIT = { windowMs: 60_000, perUser: 60 } as const;

// ── Return evidence ─────────────────────────────────────────────────────────

/**
 * Photos on a return. At least one, because "it arrived damaged" with no
 * picture is unreviewable; at most eight, because more than that is a
 * gallery nobody reads and eight parallel HEADs is already the cost of a
 * request.
 */
export const RETURN_EVIDENCE_MIN_PHOTOS = 1;
export const RETURN_EVIDENCE_MAX_PHOTOS = 8;

/**
 * Minimum description length on a buyer-placed return, after trimming. The
 * generic refund `reason` accepts one character; a return needs enough words
 * for the warehouse to know what to look for ("Tag doesn't scan, sleeve
 * seam split" is 33).
 */
export const RETURN_DESCRIPTION_MIN_LENGTH = 20;

/**
 * Default return window, in days after delivery. Bootstrap passes
 * RETURN_WINDOW_DAYS from the environment; this is only the fallback.
 */
export const DEFAULT_RETURN_WINDOW_DAYS = 10;

// ── Capabilities (all already in the permission catalog) ────────────────────

/** Reading payments, refunds and disputes. */
export const PAYMENT_READ_CAPABILITY = 'payment-royalty:read' as const;
/** Gateway configuration — System Admin only in the role catalog. */
export const PAYMENT_CONFIGURE_CAPABILITY = 'payment-royalty:configure' as const;
/** Administering payments: reviewing a parked charge, resolving a dispute. */
export const PAYMENT_MANAGE_CAPABILITY = 'payment-royalty:manage' as const;
/** Approving and executing a refund. */
export const ORDER_REFUND_CAPABILITY = 'order:refund' as const;
/** Placing an order — the buyer's own capability. */
export const ORDER_CREATE_CAPABILITY = 'order:create' as const;

export const PAYMENTS_DEFAULT_LIMIT = 20;
export const PAYMENTS_MAX_LIMIT = 100;

/**
 * Quarantine applied to a returned unit whose tag came back damaged, missing
 * or tampered with — the design document's "NFC tag flagged against resale for
 * 90 days".
 */
export const RESALE_BLOCK_DAYS = 90;

export const PAYMENT_EVENTS = {
    /** A checkout produced an order and a pending charge. */
    CHECKOUT_STARTED: 'payments.checkout.started',
    /** The gateway confirmed the money arrived. */
    PAYMENT_SUCCEEDED: 'payments.payment.succeeded',
    /**
     * The money arrived AND the order was marked paid. Tax issues the invoice
     * on this. Not published when settlement is parked for review (e.g. the
     * stock hold expired before the webhook), so no invoice goes out for an
     * order that is not actually paid.
     */
    ORDER_SETTLED: 'payments.order.settled',
    PAYMENT_FAILED: 'payments.payment.failed',
    REFUND_REQUESTED: 'payments.refund.requested',
    REFUND_APPROVED: 'payments.refund.approved',
    REFUND_PROCESSED: 'payments.refund.processed',
    /** The provider failed or cancelled a refund after it was processed — the buyer was not paid. */
    REFUND_FAILED: 'payments.refund.failed',
    /** A refund was issued at the provider that matches no approved HitBox refund. */
    REFUND_UNMATCHED: 'payments.refund.unmatched',
    DISPUTE_OPENED: 'payments.dispute.opened',
    DISPUTE_RESOLVED: 'payments.dispute.resolved',
} as const;

/** Audit event types this module writes. Registered in @hitbox/audit. */
export const PAYMENTS_AUDIT_EVENTS = {
    GATEWAY_CONFIGURE: 'payment.gateway.configure',
    PAYMENT_SETTLE: 'payment.settle',
    ORDER_REFUND: 'order.refund',
    REFUND_PROCESS: 'refund.process',
    DISPUTE_OPEN: 'dispute.open',
    DISPUTE_RESOLVE: 'dispute.resolve',
} as const;

/**
 * Provider event names this module understands, mapped to what they mean here.
 * Anything not in this map is stored (so it is never lost) and acknowledged
 * with a 200 — a webhook endpoint that 400s on an event type it does not care
 * about is a webhook endpoint the provider eventually disables.
 */
export const STRIPE_EVENT_MAP: Record<string, string> = {
    'payment_intent.succeeded': 'PAYMENT_SUCCEEDED',
    'payment_intent.payment_failed': 'PAYMENT_FAILED',
    // Cancelled before it was paid (by us, by the buyer, or by Stripe on expiry):
    // the order is cancelled and every held unit released, the same as a failure.
    'payment_intent.canceled': 'PAYMENT_FAILED',
    'charge.succeeded': 'PAYMENT_SUCCEEDED',
    'charge.failed': 'PAYMENT_FAILED',
    // Sent when the charge's balance transaction appears, which is where Stripe
    // records its processing fee. Used only to book that fee.
    'charge.updated': 'CHARGE_UPDATED',
    // The refund object itself, in every state. `charge.refunded` is left
    // out: its object is the charge, and these three already cover it.
    'refund.created': 'REFUND_UPDATED',
    'refund.updated': 'REFUND_UPDATED',
    'refund.failed': 'REFUND_UPDATED',
    'charge.dispute.created': 'DISPUTE_OPENED',
    'charge.dispute.closed': 'DISPUTE_CLOSED',
};
