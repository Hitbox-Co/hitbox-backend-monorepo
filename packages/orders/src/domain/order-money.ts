import { Prisma } from '@hitbox/database';

/**
 * An order's money at a glance — what was charged, collected and refunded,
 * how much more could be refunded, and whether a refund can be started now.
 *
 * Pure, so it is unit-testable and the rules sit in one place. The rules
 * mirror the payments module's RefundService.request exactly:
 *
 *  - only PAID / PROCESSING / SHIPPED / DELIVERED orders are refundable;
 *  - one refund at a time PER ORDER LINE: a line with a refund open
 *    (REQUESTED / AWAITING_RETURN / APPROVED) cannot take another, while the
 *    other lines of the order can;
 *  - refunds can never add up to more than a line, or the order, was charged
 *    — only PROCESSED refunds the provider has not failed count as money given
 *    back (a refund the provider FAILED or CANCELED gave the buyer nothing, so
 *    its amount can be refunded again);
 *  - the return window: RETURN_WINDOW_DAYS after delivery, then closed. A
 *    closed window blocks the *buyer* from any refund on the delivered order;
 *    staff can still raise one with nothing sent back (a goodwill refund),
 *    so for them it only means "no return" — `returnWindowOpen` tells the UI
 *    to turn the "item must be returned" toggle off.
 *
 * docs/orders/order-payments-and-refunds-api.md §3.
 */

export const REFUNDABLE_ORDER_STATUSES = ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] as const;
export const OPEN_REFUND_STATUSES = ['REQUESTED', 'AWAITING_RETURN', 'APPROVED'] as const;

export type RefundBlockedReason =
    | 'NO_PERMISSION'
    | 'ORDER_NOT_REFUNDABLE'
    | 'REFUND_IN_PROGRESS'
    | 'RETURN_WINDOW_CLOSED'
    | 'FULLY_REFUNDED';

/**
 * When the return window on a delivered order closes, or null while it has
 * not started (not delivered yet). Open strictly before that instant.
 */
export function returnWindowEndsAt(deliveredAt: Date | null, days: number): Date | null {
    return deliveredAt ? new Date(deliveredAt.getTime() + days * 86_400_000) : null;
}

/** One order line's refund position: what is left on it, and whether a refund can start on it now. */
export interface LineMoneySummary {
    lineId: string;
    position: number;
    /** What the line cost (`OrderLine.lineTotal`). */
    charged: string;
    /** Money given back against this line. */
    refunded: string;
    /** Amount of the open refund on this line, else "0.00". */
    refundInProgress: string;
    /** What a new refund on this line may ask for: the line's balance, and never more than the order has left. */
    refundable: string;
    canRequestRefund: boolean;
    refundBlockedReason: RefundBlockedReason | null;
    openRefundId: string | null;
}

export interface OrderMoneySummary {
    currency: string;
    /** What the order was charged (`Order.amount`). */
    charged: string;
    /** Sum of SUCCEEDED payment transactions. */
    paid: string;
    /** Sum of PROCESSED refunds the provider has not failed — money given back. */
    refunded: string;
    /**
     * PROCESSED refunds the provider then FAILED / CANCELED — the order says
     * refunded but the buyer has no money. Non-zero means an operator must act.
     */
    refundFailed: string;
    /** Amount of the open refund, if one is in progress; else "0.00". */
    refundInProgress: string;
    /** charged − refunded, never below zero. The most a new refund may ask for. */
    refundable: string;
    /** True when the caller can start a refund on this order right now. */
    canRequestRefund: boolean;
    /** Why not, when `canRequestRefund` is false. */
    refundBlockedReason: RefundBlockedReason | null;
    /** The open refund's id, so the UI can link to it. */
    openRefundId: string | null;
    /** When returns stop being accepted. Null until the order is delivered. */
    returnWindowEndsAt: string | null;
    /** True until `returnWindowEndsAt` — including before delivery. */
    returnWindowOpen: boolean;
    /**
     * Each line's own position, in line order. Empty for an order with no line rows.
     * With lines, `canRequestRefund` above means "some line can", and `refundable`
     * is the order's balance (the most all refunds together may still take).
     */
    lines: LineMoneySummary[];
}

type Money = Prisma.Decimal | string | number;

const ZERO = new Prisma.Decimal(0);
const toDec = (value: Money | null | undefined) => (value == null ? ZERO : new Prisma.Decimal(value));

export function buildMoneySummary(input: {
    orderStatus: string;
    orderAmount: Money;
    currency: string;
    payments: { status: string; amount: Money }[];
    refunds: {
        id: string;
        status: string;
        amount: Money | null;
        gatewayStatus?: string | null;
        /** The line the refund is against. Null on a refund that predates lines (read as the first line). */
        orderLineId?: string | null;
    }[];
    /** The order's lines, in order. Omit for an order with no line rows. */
    lines?: { id: string; position: number; lineTotal: Money }[];
    /** `order:refund:global` — the grant RefundService requires to act for a buyer. */
    callerCanRefund: boolean;
    /** True on the buyer's own screens: a closed window blocks them outright. */
    callerIsBuyer?: boolean;
    deliveredAt?: Date | null;
    /** RETURN_WINDOW_DAYS. Defaults to 10. */
    returnWindowDays?: number;
    now?: Date;
}): OrderMoneySummary {
    const windowEnd = returnWindowEndsAt(input.deliveredAt ?? null, input.returnWindowDays ?? 10);
    const windowOpen = windowEnd === null || (input.now ?? new Date()) < windowEnd;
    const charged = toDec(input.orderAmount);
    const paid = input.payments
        .filter((p) => p.status === 'SUCCEEDED')
        .reduce((sum, p) => sum.plus(toDec(p.amount)), ZERO);
    const processed = input.refunds.filter((r) => r.status === 'PROCESSED');
    const failed = (r: { gatewayStatus?: string | null }) => r.gatewayStatus === 'FAILED' || r.gatewayStatus === 'CANCELED';
    const refunded = processed.filter((r) => !failed(r)).reduce((sum, r) => sum.plus(toDec(r.amount)), ZERO);
    const refundFailed = processed.filter(failed).reduce((sum, r) => sum.plus(toDec(r.amount)), ZERO);
    const open = input.refunds.find((r) => (OPEN_REFUND_STATUSES as readonly string[]).includes(r.status)) ?? null;
    // A refund the provider failed or cancelled gave the buyer nothing, so it does not
    // count against what may be refunded: its amount is refundable again. It is shown
    // in `refundFailed`, because an operator still has to look at it.
    const refundable = Prisma.Decimal.max(ZERO, charged.minus(refunded));

    // What applies to the whole order, whichever line is asked about.
    let orderBlocked: RefundBlockedReason | null = null;
    if (!input.callerCanRefund) orderBlocked = 'NO_PERMISSION';
    else if (!(REFUNDABLE_ORDER_STATUSES as readonly string[]).includes(input.orderStatus)) orderBlocked = 'ORDER_NOT_REFUNDABLE';
    else if (input.callerIsBuyer && !windowOpen) orderBlocked = 'RETURN_WINDOW_CLOSED';

    const orderLines = input.lines ?? [];
    const firstLineId = orderLines[0]?.id ?? null;
    const isOpen = (r: { status: string }) => (OPEN_REFUND_STATUSES as readonly string[]).includes(r.status);
    const lineSummaries: LineMoneySummary[] = orderLines.map((line) => {
        const mine = input.refunds.filter((r) => (r.orderLineId ?? firstLineId) === line.id);
        const lineRefunded = mine
            .filter((r) => r.status === 'PROCESSED' && !failed(r))
            .reduce((sum, r) => sum.plus(toDec(r.amount)), ZERO);
        const lineOpen = mine.find(isOpen) ?? null;
        const lineCharged = toDec(line.lineTotal);
        const lineRefundable = Prisma.Decimal.min(
            Prisma.Decimal.max(ZERO, lineCharged.minus(lineRefunded)),
            refundable,
        );
        let lineBlocked: RefundBlockedReason | null = orderBlocked;
        if (!lineBlocked) {
            if (lineOpen) lineBlocked = 'REFUND_IN_PROGRESS';
            else if (lineRefundable.lessThanOrEqualTo(0)) lineBlocked = 'FULLY_REFUNDED';
        }
        return {
            lineId: line.id,
            position: line.position,
            charged: lineCharged.toFixed(2),
            refunded: lineRefunded.toFixed(2),
            refundInProgress: lineOpen ? toDec(lineOpen.amount).toFixed(2) : '0.00',
            refundable: lineRefundable.toFixed(2),
            canRequestRefund: lineBlocked === null,
            refundBlockedReason: lineBlocked,
            openRefundId: lineOpen?.id ?? null,
        };
    });

    let blocked: RefundBlockedReason | null;
    if (lineSummaries.length > 0) {
        // The order can take a refund if any of its lines can. When none can, say why:
        // an open refund is the most useful reason, then nothing left to refund.
        const free = lineSummaries.some((l) => l.canRequestRefund);
        blocked = free
            ? null
            : orderBlocked
            ?? (lineSummaries.some((l) => l.refundBlockedReason === 'REFUND_IN_PROGRESS') ? 'REFUND_IN_PROGRESS' : 'FULLY_REFUNDED');
    } else {
        // An order with no line rows: one refund at a time, on the order as a whole.
        blocked = orderBlocked;
        if (!blocked) {
            if (open) blocked = 'REFUND_IN_PROGRESS';
            else if (refundable.lessThanOrEqualTo(0)) blocked = 'FULLY_REFUNDED';
        }
    }
    const openAmount = input.refunds.filter(isOpen).reduce((sum, r) => sum.plus(toDec(r.amount)), ZERO);

    return {
        currency: input.currency,
        charged: charged.toFixed(2),
        paid: paid.toFixed(2),
        refunded: refunded.toFixed(2),
        refundFailed: refundFailed.toFixed(2),
        refundInProgress: openAmount.toFixed(2),
        refundable: refundable.toFixed(2),
        canRequestRefund: blocked === null,
        refundBlockedReason: blocked,
        openRefundId: open?.id ?? null,
        returnWindowEndsAt: windowEnd?.toISOString() ?? null,
        returnWindowOpen: windowOpen,
        lines: lineSummaries,
    };
}
