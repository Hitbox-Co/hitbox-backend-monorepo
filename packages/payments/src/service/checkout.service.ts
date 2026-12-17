import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import type { Logger } from 'pino';
import {
    PAYMENTS_ERROR_CODES,
    PAYMENT_EVENTS,
} from '../constants/payments.constant';
import type { IPaymentGateway } from '../domain/interfaces/payment-gateway.interface';
import { gatewayFailure } from '../domain/gateway-error';
import type { IOrderLedger, QuotedSale } from '../domain/interfaces/order-ledger.interface';
import type { IAddressBook, ITaxEstimator } from '../domain/interfaces/checkout-support.interface';
import type { IDiscountPreview } from '../domain/interfaces/discount-preview.interface';
import type { GatewayConfigRepository } from '../repository/gateway-config.repository';
import type { PaymentRepository } from '../repository/payment.repository';
import { basketLinesOf } from '../dto/payments.dto';
import type {
    CheckoutDto,
    CheckoutQuoteDto,
    CheckoutQuoteLineView,
    CheckoutQuoteView,
    CheckoutView,
} from '../dto/payments.dto';

export interface CheckoutServiceDeps {
    orders: IOrderLedger;
    payments: PaymentRepository;
    gatewayConfigs: GatewayConfigRepository;
    /** Optional: without one, the charge is completed by the provider's flow. */
    gateway?: IPaymentGateway | undefined;
    eventBus: IEventBus;
    logger: Logger;
    holdSeconds: number;
    /**
     * The buyer's address book (users). Without it, address ids go to the order
     * as given and are only checked for ownership there; production wires it.
     */
    addresses?: IAddressBook | undefined;
    /**
     * Tax arithmetic (tax). Without it the quote shows no tax and checkout never
     * asks for a billing address; production wires it.
     */
    tax?: ITaxEstimator | undefined;
    /** Shows what a coupon and automatic offers take off. Without it a quote has no discount. */
    discounts?: IDiscountPreview | undefined;
    /**
     * Whether one order may hold more than one line or unit. Off by default: a
     * multi-unit order cannot yet be packed, shipped or claimed unit by unit, so
     * the endpoint refuses it until fulfilment supports it (MULTI_ITEM_CHECKOUT_ENABLED).
     * A single line of one unit always works.
     */
    multiItemEnabled?: boolean | undefined;
}

/** Shipping when no rate applies to a line: free, and the quote says so explicitly. */
const NO_SHIPPING = '0.00';

/** A buyer's basket as the service works with it. */
interface Line {
    productId: string;
    variantId: string | null;
    /** For a box: the number of boxes. */
    quantity: number;
    /** Box only: the variant picked for each part. */
    parts?: { productId: string; variantId: string }[];
}

/** What `checkout` reads that is not in the request body. */
export interface CheckoutOptions {
    /** The client's `Idempotency-Key` header: a replay returns the same order. */
    clientRequestKey?: string | null;
}

/**
 * Checkout: the moment an order, a stock hold and a charge attempt come into
 * existence together.
 *
 * It lives in payments rather than orders because the dependency has to run
 * one way and money is the thing that starts the sequence — orders implements
 * `IOrderLedger` and knows nothing about gateways. See
 * docs/finance/module-boundaries.md.
 *
 * One checkout is ONE order and ONE charge, however many lines the basket has:
 * the PaymentIntent is for the order's grand total, and the same idempotency
 * key (`order:<id>:attempt:1`) makes any retry land on the same PaymentIntent.
 *
 * What this method deliberately does **not** do is decide that the buyer has
 * paid. It records intent: an order awaiting payment, units held for a
 * quarter of an hour, a PENDING transaction with an idempotency key. The only
 * thing that turns any of that into a sale is a verified webhook.
 */
export class CheckoutService {
    constructor(private readonly deps: CheckoutServiceDeps) { }

    async checkout(dto: CheckoutDto, buyerId: string, options: CheckoutOptions = {}): Promise<CheckoutView> {
        const lines = basketLinesOf(dto);
        this.assertBasketAllowed(lines);
        const marketId = dto.marketId ?? null;
        const clientRequestKey = options.clientRequestKey ?? null;

        // 0. A retry of a checkout whose response was lost (timeout, app
        //    killed, double tap) must not place a second order and hold a
        //    second set of units. If this buyer already has an unpaid order for
        //    this exact basket with live holds (or this Idempotency-Key was
        //    used), hand that one back — same order, same charge. Once the
        //    holds lapse, a new checkout starts fresh.
        const openOrderId = await this.deps.orders.findOpenCheckout({
            buyerId,
            lines,
            marketId,
            clientRequestKey,
            couponCode: dto.couponCode ?? null,
        });
        if (openOrderId) {
            this.deps.logger.info(
                { orderId: openOrderId, buyerId },
                'checkout repeated while an order is open — resuming it',
            );
            return this.resume(openOrderId, buyerId);
        }

        // 0b. Addresses. The same check the quote runs: an id that is not the
        //     buyer's is ignored, an archived one is refused. A taxed sale with
        //     no billing address is refused here, *before* any stock is held,
        //     because the billing country is what picks the tax on the invoice
        //     and the currency fallback is only a guess.
        const addresses = await this.resolveAddresses(dto, buyerId);
        await this.requireBillingWhenTaxed(lines, marketId, addresses.billingId !== null);

        // 1. Order + every line's stock hold, in one transaction inside the
        //    orders module. It throws OUT_OF_STOCK / NOT_PURCHASABLE / NO_PRICE /
        //    MIXED_ORGANIZATIONS itself — those are the buyer's answers, and
        //    orders is what knows them. A line that cannot be held fails the
        //    whole order and leaves nothing behind.
        const placed = await this.deps.orders.placeOrder({
            buyerId,
            lines,
            marketId,
            holdSeconds: this.deps.holdSeconds,
            termsAccepted: dto.termsAccepted,
            shippingAddressId: addresses.shippingId,
            billingAddressId: addresses.billingId,
            clientRequestKey,
            couponCode: dto.couponCode ?? null,
        });
        const holds = placed.lines.flatMap((line) =>
            line.skuIds.map((skuId, i) => ({
                reservationId: line.reservationIds[i] as string,
                skuId,
                orderLineId: line.lineId as string | null,
            })),
        );

        // 2. Which gateway credentials apply to this sale. (A basket belongs to one
        //    organization, so there is exactly one answer.)
        const config = await this.deps.gatewayConfigs.resolve({
            gateway: dto.gateway,
            organizationId: placed.organizationId,
        });
        if (!config) {
            throw AppError.badRequest(
                'No active payment configuration exists for this drop.',
                PAYMENTS_ERROR_CODES.NO_GATEWAY,
                { gateway: dto.gateway },
            );
        }

        // 3. The charge attempt. The idempotency key is derived from the order,
        //    not random: a client retrying the same checkout must land on the
        //    same transaction, and only the order identifies "the same
        //    checkout" across a retry that lost its response. The amount is the
        //    order's grand total — one charge for the whole basket.
        const idempotencyKey = `order:${placed.orderId}:attempt:1`;
        const transactionId = randomUUID();
        const now = new Date();

        const { transaction, created } = await this.deps.payments.createOrGet({
            id: transactionId,
            orderId: placed.orderId,
            gateway: dto.gateway,
            status: 'INITIATED',
            idempotencyKey,
            amount: new Prisma.Decimal(placed.amount),
            currency: placed.currency as never,
            needsReview: false,
            createdAt: now,
            updatedAt: now,
        });

        if (!created) {
            this.deps.logger.info(
                { orderId: placed.orderId, transactionId: transaction.id },
                'checkout retried — returning the existing charge attempt',
            );
        }

        // 4. Ask the provider to create the charge, if an adapter is wired.
        //    Without one the client completes payment through the provider's
        //    own hosted flow and the webhook is what settles the order.
        //
        //    Also on a retry while the charge is still open: the idempotency
        //    key makes the provider hand back the same intent, so a client that
        //    lost the first response still gets its client token, and a first
        //    attempt that failed at the provider is simply made again.
        let gatewayRef: string | null = transaction.gatewayRef;
        let clientToken: string | null = null;
        let status = transaction.status;

        if (this.deps.gateway && (status === 'INITIATED' || status === 'PENDING')) {
            const charge = await this.deps.gateway
                .createCharge({
                    orderId: placed.orderId,
                    paymentTransactionId: transaction.id,
                    amount: placed.amount,
                    currency: placed.currency,
                    idempotencyKey,
                    buyerId,
                    credentialsRef: config.credentialsRef,
                    metadata: { orderId: placed.orderId, lineCount: String(placed.lines.length) },
                })
                .catch((error: unknown) => gatewayFailure(error, 'start this payment'));
            gatewayRef = charge.gatewayRef;
            clientToken = charge.clientToken;

            if (status === 'INITIATED') {
                await this.deps.payments.transition({
                    id: transaction.id,
                    from: 'INITIATED',
                    data: { status: 'PENDING', gatewayRef: charge.gatewayRef },
                });
                status = 'PENDING';
            }
        }

        await this.deps.eventBus.publish(PAYMENT_EVENTS.CHECKOUT_STARTED, {
            orderId: placed.orderId,
            paymentTransactionId: transaction.id,
            buyerId,
            skuId: placed.skuId,
            skuIds: holds.map((h) => h.skuId),
            lineCount: placed.lines.length,
            amount: placed.amount,
            currency: placed.currency,
        });

        this.deps.logger.info(
            {
                orderId: placed.orderId,
                lineCount: placed.lines.length,
                units: holds.length,
                transactionId: transaction.id,
                amount: placed.amount,
                currency: placed.currency,
            },
            'checkout started',
        );

        return {
            orderId: placed.orderId,
            paymentTransactionId: transaction.id,
            skuId: placed.skuId,
            reservationId: placed.reservationId,
            reservationExpiresAt: placed.expiresAt,
            amount: placed.amount,
            currency: placed.currency,
            gateway: dto.gateway,
            lineCount: placed.lines.length,
            holds,
            status,
            clientToken,
            gatewayRef,
        };
    }

    /**
     * What the buyer will be charged, before they pay. No side effects: no
     * order, no stock hold, no Stripe call.
     *
     * Prices are tax-inclusive, so a line's total is its sticker price (plus
     * shipping, which is zero) and the tax is the part of it that is tax. The
     * split comes from the tax module's own invoice arithmetic, and checkout
     * charges `order.amount`, which is the sum of the same `unitPrice × quantity`:
     * so the quote, the charge and the invoice total are the same number by
     * construction.
     *
     * Every line is quoted in ONE market (the first line's, unless the app sent
     * `marketId`), because one charge has one currency.
     */
    async quote(dto: CheckoutQuoteDto, buyerId: string): Promise<CheckoutQuoteView> {
        const lines = basketLinesOf(dto);
        this.assertBasketAllowed(lines);
        const addresses = await this.resolveAddresses(dto, buyerId);

        let marketId = dto.marketId ?? null;
        const sales: { line: Line; sale: QuotedSale }[] = [];
        for (const line of lines) {
            const sale = await this.deps.orders.quoteSale({
                productId: line.productId,
                variantId: line.variantId,
                marketId,
                quantity: line.quantity,
                parts: line.parts ?? null,
                buyerId,
                shippingAddressId: addresses.shippingId,
                billingAddressId: addresses.billingId,
            });
            // The first line decides the market the rest are priced in.
            marketId = marketId ?? sale.marketId;
            sales.push({ line, sale });
        }

        const priced: CheckoutQuoteLineView[] = [];
        let subtotal = new Prisma.Decimal(0);
        let taxTotal = new Prisma.Decimal(0);
        let shippingTotal = new Prisma.Decimal(0);
        let billingAddressRequired = false;
        let firstEstimate: Awaited<ReturnType<ITaxEstimator['estimate']>> | null = null;

        for (const [index, { line, sale }] of sales.entries()) {
            const lineSubtotal = new Prisma.Decimal(sale.unitPrice).times(line.quantity);
            // Tax on the line's whole price, so rounding happens once per line like the invoice.
            const estimate = this.deps.tax
                ? await this.estimateSale(sale, lineSubtotal, addresses.billing)
                : null;
            if (index === 0 && this.deps.tax) {
                // The top-level fields describe one unit of the first line. For a single
                // unit that is the estimate just made; otherwise one more call for the unit.
                firstEstimate = line.quantity === 1
                    ? estimate
                    : await this.estimateSale(sale, new Prisma.Decimal(sale.unitPrice), addresses.billing);
            }
            // Shipping for this line's quantity, from the market's rates (zero if none applies).
            const shipping = new Prisma.Decimal(sale.shippingAmount ?? NO_SHIPPING);
            const lineTax = new Prisma.Decimal(estimate?.taxAmount ?? '0.00');
            subtotal = subtotal.plus(lineSubtotal);
            taxTotal = taxTotal.plus(lineTax);
            shippingTotal = shippingTotal.plus(shipping);
            if (addresses.billing === null && (await this.isTaxedWithoutAddress(sale))) {
                billingAddressRequired = true;
            }
            priced.push({
                productId: sale.productId,
                variantId: sale.variantId,
                quantity: line.quantity,
                unitPrice: sale.unitPrice,
                lineSubtotal: lineSubtotal.toFixed(2),
                taxType: estimate?.taxType ?? null,
                taxRate: estimate?.taxRate ?? '0.000',
                taxAmount: lineTax.toFixed(2),
                shippingAmount: shipping.toFixed(2),
                discountAmount: '0.00',
                lineTotal: lineSubtotal.plus(shipping).toFixed(2),
                availability: sale.availability,
                unavailableReason: sale.unavailableReason,
                parts: sale.parts ?? null,
            });
        }

        // Discounts: the coupon the buyer entered and any automatic offer, from the discounts module.
        let discountTotal = new Prisma.Decimal(0);
        let discountView: CheckoutQuoteView['discount'] = null;
        const marketForDiscount = marketId ?? sales[0]!.sale.marketId;
        if (this.deps.discounts && marketForDiscount) {
            const result = await this.deps.discounts.preview({
                buyerId,
                marketId: marketForDiscount,
                currency: sales[0]!.sale.currency,
                couponCode: dto.couponCode ?? null,
                lines: priced.map((p, index) => ({
                    lineKey: String(index),
                    productId: p.productId,
                    quantity: p.quantity,
                    unitMinor: Math.round(Number(p.unitPrice) * 100),
                    subtotalMinor: Math.round(Number(p.lineSubtotal) * 100),
                    shippingMinor: Math.round(Number(p.shippingAmount) * 100),
                })),
            });
            for (const [index, entry] of priced.entries()) {
                const alloc = result.perLine.find((l) => l.lineKey === String(index));
                if (!alloc || (alloc.amountMinor === 0 && alloc.shippingMinor === 0)) continue;
                const lineDiscount = new Prisma.Decimal(alloc.amountMinor + alloc.shippingMinor).div(100);
                entry.discountAmount = lineDiscount.toFixed(2);
                entry.lineTotal = new Prisma.Decimal(entry.lineSubtotal)
                    .plus(entry.shippingAmount).minus(lineDiscount).toFixed(2);
                // Tax is recomputed on what is paid for the goods, as the order will freeze it.
                if (this.deps.tax && alloc.amountMinor > 0) {
                    const net = new Prisma.Decimal(entry.lineSubtotal).minus(new Prisma.Decimal(alloc.amountMinor).div(100));
                    const re = await this.estimateSale(sales[index]!.sale, net, addresses.billing);
                    taxTotal = taxTotal.minus(entry.taxAmount).plus(re.taxAmount);
                    entry.taxAmount = new Prisma.Decimal(re.taxAmount).toFixed(2);
                }
                discountTotal = discountTotal.plus(lineDiscount);
            }
            if (result.applied.length > 0) {
                discountView = {
                    couponCode: dto.couponCode?.trim().toUpperCase() ?? null,
                    applied: result.applied.map((a) => ({
                        campaignKey: a.campaignKey,
                        couponCode: a.couponCode,
                        type: a.type,
                        amount: new Prisma.Decimal(a.amountMinor).div(100).toFixed(2),
                    })),
                    totalAmount: discountTotal.toFixed(2),
                };
            }
        }

        const first = sales[0]!.sale;
        const total = subtotal.plus(shippingTotal).minus(discountTotal);
        // The basket is only as buyable as its worst line.
        const blocked = sales.find(({ sale }) => sale.availability !== 'IN_STOCK')?.sale ?? null;

        return {
            // The top-level fields describe the first line, as before multi-item orders.
            productId: first.productId,
            variantId: first.variantId,
            marketId: first.marketId,
            currency: first.currency,
            unitPrice: first.unitPrice,
            subtotal: firstEstimate?.subtotal ?? first.unitPrice,
            taxType: firstEstimate?.taxType ?? null,
            taxRate: firstEstimate?.taxRate ?? '0.000',
            taxAmount: firstEstimate?.taxAmount ?? '0.00',
            // Like the other top-level fields, the first line's.
            shippingAmount: new Prisma.Decimal(first.shippingAmount ?? NO_SHIPPING).toFixed(2),
            totalAmount: total.toFixed(2),
            availability: blocked?.availability ?? 'IN_STOCK',
            unavailableReason: blocked?.unavailableReason ?? null,
            billingAddressRequired,
            discount: discountView,
            lines: priced,
            totals: {
                subtotal: subtotal.toFixed(2),
                taxAmount: taxTotal.toFixed(2),
                shippingAmount: shippingTotal.toFixed(2),
                discountAmount: discountTotal.toFixed(2),
                totalAmount: total.toFixed(2),
            },
        };
    }

    /**
     * Refuses more than one line or unit while multi-item checkout is off. A
     * single line of one unit is always fine, so existing app builds are unaffected.
     */
    private assertBasketAllowed(lines: Line[]): void {
        if (this.deps.multiItemEnabled) return;
        if (lines.length > 1 || lines.some((l) => l.quantity > 1)) {
            throw AppError.badRequest(
                'Buying several items in one order is not available yet. Check out one item at a time.',
                PAYMENTS_ERROR_CODES.MULTI_ITEM_DISABLED,
            );
        }
    }

    /** Runs the ownership check once and keeps only the ids that survive it. */
    private async resolveAddresses(
        dto: { shippingAddressId?: string | undefined; billingAddressId?: string | undefined },
        buyerId: string,
    ): Promise<{
        shippingId: string | null;
        billingId: string | null;
        billing: { id: string; countryCode: string; state: string | null } | null;
    }> {
        if (!this.deps.addresses) {
            return {
                shippingId: dto.shippingAddressId ?? null,
                billingId: dto.billingAddressId ?? null,
                billing: null,
            };
        }
        const { shipping, billing } = await this.deps.addresses.resolveForCheckout(buyerId, {
            shippingAddressId: dto.shippingAddressId ?? null,
            billingAddressId: dto.billingAddressId ?? null,
        });
        return { shippingId: shipping?.id ?? null, billingId: billing?.id ?? null, billing };
    }

    /**
     * Refuses a checkout that would be taxed but names no billing country.
     * Only fires on a line that is actually buyable: sold-out and closed drops
     * fall through so the buyer gets the real reason from `placeOrder`.
     */
    private async requireBillingWhenTaxed(
        lines: Line[],
        marketId: string | null,
        hasBilling: boolean,
    ): Promise<void> {
        if (hasBilling || !this.deps.tax) return;
        for (const line of lines) {
            const sale = await this.deps.orders.quoteSale({
                productId: line.productId,
                variantId: line.variantId,
                marketId,
                quantity: line.quantity,
                parts: line.parts ?? null,
            });
            if (sale.availability !== 'IN_STOCK') continue;
            if (!(await this.isTaxedWithoutAddress(sale))) continue;

            throw AppError.badRequest(
                'Add a billing address: the tax on this purchase depends on where you are billed.',
                PAYMENTS_ERROR_CODES.BILLING_ADDRESS_REQUIRED,
                { currency: sale.currency },
            );
        }
    }

    /** Would this sale be taxed in the currency's fallback country? Free drops never are. */
    private async isTaxedWithoutAddress(sale: {
        productId: string;
        currency: string;
        unitPrice: string;
        parts?: { productId: string }[] | null;
    }): Promise<boolean> {
        if (!this.deps.tax || !new Prisma.Decimal(sale.unitPrice).gt(0)) return false;
        // A box is taxed through its parts.
        const productIds = sale.parts?.length ? sale.parts.map((p) => p.productId) : [sale.productId];
        for (const productId of productIds) {
            if (await this.deps.tax.taxedByDefault({ productId, currency: sale.currency })) return true;
        }
        return false;
    }

    /**
     * The tax inside `amount` for one quoted line. A box (a sale with `parts`) is
     * taxed part by part, each with its own drop's tax rules, on its share of
     * `amount`, exactly as the order freezes it; the results are added up.
     */
    private async estimateSale(
        sale: QuotedSale,
        amount: Prisma.Decimal,
        billing: { countryCode: string; state: string | null } | null,
    ): Promise<Awaited<ReturnType<ITaxEstimator['estimate']>>> {
        const tax = this.deps.tax!;
        const base = {
            countryCode: billing?.countryCode ?? null,
            stateCode: billing?.state ?? null,
            currency: sale.currency,
        };
        const parts = sale.parts ?? [];
        if (parts.length === 0) {
            return tax.estimate({ ...base, productId: sale.productId, unitPrice: amount.toFixed(2) });
        }
        const whole = parts.reduce((sum, p) => sum.plus(p.subtotal), new Prisma.Decimal(0));
        const results = await Promise.all(
            parts.map((part) =>
                tax.estimate({
                    ...base,
                    productId: part.productId,
                    unitPrice: (whole.gt(0)
                        ? new Prisma.Decimal(part.subtotal).times(amount).dividedBy(whole)
                        : new Prisma.Decimal(0)
                    ).toDecimalPlaces(2).toFixed(2),
                }),
            ),
        );
        const sum = (pick: (r: (typeof results)[number]) => string) =>
            results.reduce((total, r) => total.plus(pick(r)), new Prisma.Decimal(0));
        const subtotal = sum((r) => r.subtotal);
        const taxAmount = sum((r) => r.taxAmount);
        const rates = new Set(results.map((r) => r.taxRate));
        return {
            countryCode: results[0]!.countryCode,
            stateCode: results[0]!.stateCode,
            taxType: results.find((r) => r.taxType !== null)?.taxType ?? null,
            // One rate when the parts share it; otherwise the box's effective rate.
            taxRate: rates.size === 1
                ? results[0]!.taxRate
                : (subtotal.gt(0) ? taxAmount.dividedBy(subtotal).times(100) : new Prisma.Decimal(0)).toFixed(3),
            subtotal: subtotal.toFixed(2),
            taxAmount: taxAmount.toFixed(2),
            totalAmount: subtotal.plus(taxAmount).toFixed(2),
        };
    }

    /**
     * Back to the payment screen for an order the buyer already placed — they
     * closed the tab, the app was killed, the card was declined and they want
     * to try another. Same order, same held units, same charge: the original
     * idempotency key makes the provider hand back the *same* intent, so this
     * can never create a second charge. docs/orders/buyer-orders-api.md.
     *
     * Only while the order is unpaid and its holds are live; after that the
     * pieces may have gone to someone else and the buyer starts a new checkout.
     */
    async resume(orderId: string, buyerId: string): Promise<CheckoutView> {
        const order = await this.deps.orders.findOrderSummary(orderId);
        if (!order || order.buyerId !== buyerId) {
            throw AppError.notFound('Order not found.', PAYMENTS_ERROR_CODES.NOT_FOUND);
        }
        if (order.status !== 'PENDING_PAYMENT') {
            throw AppError.conflict(
                order.status === 'CANCELLED'
                    ? 'This order was cancelled. Start a new checkout.'
                    : 'This order has already been paid.',
                PAYMENTS_ERROR_CODES.ORDER_NOT_PAYABLE,
                { status: order.status },
            );
        }
        const hold = await this.deps.orders.findLiveHold(orderId);
        if (!hold) {
            throw AppError.conflict(
                'The time to pay for this order has run out and the pieces have been released. Start a new checkout.',
                PAYMENTS_ERROR_CODES.RESERVATION_EXPIRED,
            );
        }

        const transaction = (await this.deps.payments.findByOrder(orderId))
            .find((t) => t.status === 'INITIATED' || t.status === 'PENDING');
        if (!transaction) {
            throw AppError.conflict(
                'This order has no open payment attempt. Start a new checkout.',
                PAYMENTS_ERROR_CODES.ORDER_NOT_PAYABLE,
            );
        }

        let clientToken: string | null = null;
        let gatewayRef = transaction.gatewayRef;
        let status = transaction.status;
        if (this.deps.gateway) {
            const config = await this.deps.gatewayConfigs.resolve({
                gateway: transaction.gateway,
                organizationId: order.organizationId,
            });
            if (!config) {
                throw AppError.badRequest(
                    'No active payment configuration exists for this drop.',
                    PAYMENTS_ERROR_CODES.NO_GATEWAY,
                    { gateway: transaction.gateway },
                );
            }
            const charge = await this.deps.gateway
                .createCharge({
                    orderId,
                    paymentTransactionId: transaction.id,
                    amount: order.amount,
                    currency: order.currency,
                    idempotencyKey: transaction.idempotencyKey,
                    buyerId,
                    credentialsRef: config.credentialsRef,
                    metadata: { orderId, lineCount: String(order.lineCount) },
                })
                .catch((error: unknown) => gatewayFailure(error, 'resume this payment'));
            clientToken = charge.clientToken;
            gatewayRef = charge.gatewayRef;
            if (status === 'INITIATED') {
                await this.deps.payments.transition({
                    id: transaction.id,
                    from: 'INITIATED',
                    data: { status: 'PENDING', gatewayRef: charge.gatewayRef },
                });
                status = 'PENDING';
            }
        }

        this.deps.logger.info({ orderId, transactionId: transaction.id }, 'checkout resumed');
        return {
            orderId,
            paymentTransactionId: transaction.id,
            skuId: hold.skuId,
            reservationId: hold.reservationId,
            reservationExpiresAt: hold.expiresAt.toISOString(),
            amount: order.amount,
            currency: order.currency,
            gateway: transaction.gateway,
            lineCount: order.lineCount,
            holds: hold.units,
            status,
            clientToken,
            gatewayRef,
        };
    }
}
