/**
 * What the checkout quote needs from the discounts module to show the buyer what a
 * coupon (and any automatic offer) takes off. Payments defines the port, bootstrap
 * connects it, so payments never imports discounts. Read-only: nothing is reserved.
 * Amounts are integer minor units.
 */
export interface DiscountPreviewLine {
    lineKey: string;
    productId: string;
    quantity: number;
    unitMinor: number;
    subtotalMinor: number;
    shippingMinor: number;
}

export interface DiscountPreview {
    totalMinor: number;
    shippingWaivedMinor: number;
    perLine: { lineKey: string; amountMinor: number; shippingMinor: number }[];
    applied: { campaignKey: string; couponCode: string | null; type: string; amountMinor: number }[];
}

export interface IDiscountPreview {
    /** Throws an AppError carrying the coupon error code when the entered coupon is not valid. */
    preview(input: {
        buyerId: string;
        marketId: string;
        currency: string;
        couponCode: string | null;
        lines: DiscountPreviewLine[];
    }): Promise<DiscountPreview>;
}
