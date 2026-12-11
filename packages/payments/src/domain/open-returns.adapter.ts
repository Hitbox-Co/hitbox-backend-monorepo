import type { IOrderLedger } from './interfaces/order-ledger.interface';
import type { RefundRepository } from '../repository/refund.repository';

/**
 * Matches `IOpenReturns` in @hitbox/finance (structural; bootstrap checks it).
 *
 * A sale is not paid out to the artist while a return on it is still in flight
 * (requested, awaiting the item, or approved but not yet refunded): the return
 * must be settled before the payout is worked out. Answered per unit, so a
 * return on one line of an order does not hold back the other lines.
 *
 * A refund with no line recorded (one from before order lines) holds the whole
 * order, which is the conservative answer.
 */
export class OpenReturnsAdapter {
    constructor(
        private readonly refunds: Pick<RefundRepository, 'findOpenForOrders'>,
        private readonly orders: Pick<IOrderLedger, 'findLineUnits'>,
    ) { }

    async heldUnits(orderIds: string[]): Promise<{ orderIds: string[]; unitIds: string[] }> {
        const open = await this.refunds.findOpenForOrders([...new Set(orderIds)]);
        const wholeOrders = new Set<string>();
        const unitIds = new Set<string>();
        for (const refund of open) {
            if (!refund.orderLineId) {
                wholeOrders.add(refund.orderId);
                continue;
            }
            const line = await this.orders.findLineUnits({
                orderId: refund.orderId,
                orderLineId: refund.orderLineId,
            });
            if (!line) {
                wholeOrders.add(refund.orderId);
                continue;
            }
            for (const unit of line.units) unitIds.add(unit.unitId);
        }
        return { orderIds: [...wholeOrders], unitIds: [...unitIds] };
    }
}
