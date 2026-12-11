/**
 * Which sold units still have a return in flight.
 *
 * A sale is not paid out while a return on it is open (requested, awaiting the
 * item, approved but not yet refunded): the return has to be settled before the
 * quarterly payout is worked out. Payments owns refunds, so finance asks
 * through this port and bootstrap injects payments' adapter.
 */
export interface IOpenReturns {
    /**
     * For these orders: the OrderLineUnit ids held by an open return, plus the
     * orders held as a whole (a return with no line recorded, or a unit the
     * adapter could not resolve). An entry is held when its unit is in
     * `unitIds`, or its order is in `orderIds`.
     */
    heldUnits(orderIds: string[]): Promise<{ orderIds: string[]; unitIds: string[] }>;
}

/** Nothing held: for tests and for a deployment that runs finance without payments. */
export const NO_OPEN_RETURNS: IOpenReturns = {
    heldUnits: async () => ({ orderIds: [], unitIds: [] }),
};
