import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import type { PrismaClient } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import { BASKET_ERROR_CODES, ORDERS_ERROR_CODES } from '../constants/orders.constant';
import { basketKey, normaliseBasket, partsKeyOf } from '../domain/checkout-key';
import type { BasketLine, BasketPartChoice } from '../domain/checkout-key';
import { splitGroupPrice } from '../domain/group-price';
import type { IDiscountPricing, DiscountQuote } from '../domain/interfaces/discount-pricing.interface';
import type { ILineTaxQuoter, LineTaxSnapshot } from '../domain/interfaces/line-tax.interface';
import { chooseMarket } from '../domain/market-resolution';
import { fromMinorUnits, taxInNet, toMinorUnits } from '../domain/minor-units';
import {
    resolveShippingRate,
    shippingForLine,
    shippingSnapshotOf,
} from '../domain/shipping-rate';
import type { ShippingRateRow } from '../domain/shipping-rate';
import { recordStatusChange } from './order-history';
import { lockSku, unitTakenByAnotherOrder } from './sku-lock';

/**
 * The write side of an order's life: placing it, settling it, cancelling it,
 * refunding it, and letting go of stock it no longer holds.
 *
 * Split from `OrderRepository` (which is all reads for the admin screens)
 * because the two have almost nothing in common: this one is transactional,
 * concurrency-sensitive and driven entirely by the payments module through a
 * port, while that one is projections and pagination.
 *
 * One rule runs through everything here: **every state change is a guarded
 * `updateMany`, never an `update`.** Each of these is reachable from a webhook
 * the provider may deliver twice, from a client retrying, and from an operator
 * pressing a button — and the difference between "guarded" and "not" is the
 * difference between a no-op and a second revenue posting.
 */

/** What the catalog says about a drop at the moment someone tries to buy it. */
interface PurchasableProduct {
    id: string;
    name: string;
    status: string;
    isActive: boolean;
    archivedAt: Date | null;
    organizationId: string | null;
    /** Drives category-level shipping rates. */
    category: string | null;
    /** Discount targeting. */
    collectionId: string | null;
    artistId: string | null;
    releaseStart: Date | null;
    releaseEnd: Date | null;
    /** GROUP: a box of other drops, sold as one line per part. docs/products/group-drops.md. */
    kind: 'SINGLE' | 'GROUP';
    /** For a box: how many boxes may be sold. */
    totalSupply: number;
}

/** One part of a box, as checkout needs it. */
interface GroupPartRow {
    quantity: number;
    child: {
        id: string;
        name: string;
        isActive: boolean;
        archivedAt: Date | null;
        dropVariants: { id: string }[];
    };
}

/** What the market fallback may look at when no marketId was sent. */
export interface MarketHints {
    buyerId?: string | null;
    shippingAddressId?: string | null;
    billingAddressId?: string | null;
}

/**
 * Which price rows may price a variant: its own, or the drop-level one
 * (`variantId: null`) that the admin saves when a drop has a single price for
 * all its variants. A sale with no variant matches only the drop-level row.
 */
const priceVariantWhere = (variantId: string | null): Prisma.DropPriceWhereInput =>
    variantId ? { OR: [{ variantId }, { variantId: null }] } : { variantId: null };

export interface PlaceOrderParams {
    buyerId: string;
    /** The basket: one or more lines. Duplicate drop+variant lines are merged. */
    lines: BasketLine[];
    marketId: string | null;
    holdSeconds: number;
    termsAccepted: boolean;
    shippingAddressId: string | null;
    billingAddressId: string | null;
    /** Optional client Idempotency-Key, unique per buyer. */
    clientRequestKey?: string | null;
    /** A coupon code the buyer entered. Validated for real inside placeOrder. */
    couponCode?: string | null;
    now: Date;
}

export interface PlacedLine {
    lineId: string;
    position: number;
    productId: string;
    variantId: string | null;
    quantity: number;
    unitPrice: Prisma.Decimal;
    subtotal: Prisma.Decimal;
    /** The tax inside `subtotal`. */
    taxAmount: Prisma.Decimal;
    shippingAmount: Prisma.Decimal;
    /** Item discount plus shipping waived, as stored on the line. */
    discountAmount: Prisma.Decimal;
    /** subtotal + shippingAmount - discountAmount. */
    lineTotal: Prisma.Decimal;
    costOfGoods: Prisma.Decimal | null;
    /** One held unit per quantity. */
    skuIds: string[];
    reservationIds: string[];
    /** Set when the line is one part of a box. */
    group?: { dropId: string; key: string; quantity: number } | null;
}

export interface PlaceOrderResult {
    orderId: string;
    lines: PlacedLine[];
    organizationId: string | null;
    marketId: string | null;
    /** The grand total the card is charged: the sum of the lines. */
    amount: Prisma.Decimal;
    currency: string;
    expiresAt: Date;
}

/** What claiming part of a refundable balance came to. */
export type ReserveRefundResult =
    | {
        ok: true;
        orderLineId: string;
        /** The line's refunded total after this claim. */
        lineRefunded: string;
        lineFullyRefunded: boolean;
        /** The order's refunded total after this claim. */
        orderRefunded: string;
        orderFullyRefunded: boolean;
    }
    | {
        ok: false;
        /** No such line (or the order has several and none was named). */
        reason: 'LINE_NOT_FOUND' | 'LINE_BALANCE' | 'ORDER_BALANCE';
    };

export interface QuoteSaleResult {
    productId: string;
    variantId: string | null;
    marketId: string | null;
    currency: string;
    unitPrice: Prisma.Decimal;
    availability: 'IN_STOCK' | 'SOLD_OUT' | 'NOT_ON_SALE';
    unavailableReason: 'NOT_PUBLISHED' | 'NOT_OPEN_YET' | 'CLOSED' | 'SOLD_OUT' | null;
    /** Free units right now, counted only up to the quantity asked about. */
    availableUnits: number;
    /** What shipping costs for `quantity` units of this line (tax included), `0.00` if no rate applies. */
    shippingAmount: Prisma.Decimal;
    /**
     * Box only: how the box price splits across its parts for `quantity` boxes,
     * exactly as checkout will freeze it. Tax is worked out per part from this.
     */
    parts?: { productId: string; variantId: string | null; quantity: number; subtotal: Prisma.Decimal }[] | null;
}

/** Why a drop cannot be bought right now, or null when its window is open. */
function saleWindowProblem(
    product: PurchasableProduct,
    now: Date,
): {
    reason: 'NOT_PUBLISHED' | 'NOT_OPEN_YET' | 'CLOSED';
    message: string;
    details: Record<string, unknown>;
} | null {
    if (!['PUBLISHED', 'ACTIVE'].includes(product.status)) {
        return {
            reason: 'NOT_PUBLISHED',
            message: `This drop is not on sale (${product.status}).`,
            details: { status: product.status },
        };
    }
    if (product.releaseStart && product.releaseStart > now) {
        return {
            reason: 'NOT_OPEN_YET',
            message: 'This drop has not opened yet.',
            details: { releaseStart: product.releaseStart.toISOString() },
        };
    }
    if (product.releaseEnd && product.releaseEnd <= now) {
        return {
            reason: 'CLOSED',
            message: 'This drop has closed.',
            details: { releaseEnd: product.releaseEnd.toISOString() },
        };
    }
    return null;
}

/**
 * A unit nobody else holds: active, unclaimed, not allocated to an order, and
 * not held by a live reservation. Shared by checkout (which then takes the
 * hold) and the quote (which only looks).
 */
function availableSkuWhere(
    params: { productId: string; variantId: string | null },
    now: Date,
): Prisma.SkuWhereInput {
    return {
        productId: params.productId,
        ...(params.variantId ? { variantId: params.variantId } : {}),
        isActive: true,
        archivedAt: null,
        claimedStatus: 'UNCLAIMED',
        resaleBlocked: false,
        orders: { none: {} },
        inventoryReservations: {
            none: {
                OR: [{ status: 'COMMITTED' }, { status: 'HELD', expiresAt: { gt: now } }],
            },
        },
    };
}

/** The price row a line is charged from. */
type CurrentPrice = Awaited<ReturnType<OrderWriteRepository['findCurrentPrice']>>;

/**
 * One line to be written. For a box this is one of its parts: `line` names the
 * part drop, `target` is the box (shipping and discounts look at it) and
 * `group` ties the part lines of one box entry together.
 */
interface PricedEntry {
    line: BasketLine;
    position: number;
    price: CurrentPrice;
    unitPrice: Prisma.Decimal;
    subtotal: Prisma.Decimal;
    lineTotal: Prisma.Decimal;
    target: PurchasableProduct;
    group: {
        dropId: string;
        name: string;
        key: string;
        /** Number of boxes. */
        quantity: number;
        boxPrice: Prisma.Decimal;
        /** The box's first part line: it carries the box's shipping. */
        first: boolean;
    } | null;
}

/** One part of a box, priced: what its order line will say. */
interface SplitPart {
    productId: string;
    variantId: string | null;
    /** Units for all the boxes on the line. */
    quantity: number;
    unitPrice: Prisma.Decimal;
    subtotal: Prisma.Decimal;
    costOfGoods: Prisma.Decimal | null;
}

/**
 * Checks a box line's part choices against the box, in place: every part is a
 * live drop, a part with variants has one picked (and only from its own), and
 * nothing is picked for a drop that is not in the box. docs/products/group-drops.md.
 */
function resolvePartChoices(box: PurchasableProduct, parts: GroupPartRow[], line: BasketLine): void {
    if (line.variantId) {
        throw AppError.badRequest(
            'A box has no variants of its own. Pick each part\'s variant in `parts`.',
            ORDERS_ERROR_CODES.GROUP_PART_INVALID,
            { productId: box.id },
        );
    }
    if (parts.length === 0) {
        throw AppError.badRequest('This box has nothing in it yet.', ORDERS_ERROR_CODES.NOT_PURCHASABLE, {
            productId: box.id,
        });
    }
    const inBox = new Set(parts.map((p) => p.child.id));
    const stray = (line.parts ?? []).filter((choice) => !inBox.has(choice.productId));
    if (stray.length > 0) {
        throw AppError.badRequest(
            'Some `parts` are not in this box.',
            ORDERS_ERROR_CODES.GROUP_PART_INVALID,
            { productId: box.id, notInBox: stray.map((s) => s.productId) },
        );
    }
    for (const part of parts) {
        if (!part.child.isActive || part.child.archivedAt !== null) {
            throw AppError.badRequest(
                `${part.child.name} in this box is no longer available.`,
                ORDERS_ERROR_CODES.NOT_PURCHASABLE,
                { productId: box.id, partId: part.child.id },
            );
        }
        const choice = line.parts?.find((c) => c.productId === part.child.id)?.variantId ?? null;
        const variants = part.child.dropVariants.map((v) => v.id);
        if (variants.length > 0 && !choice) {
            throw AppError.badRequest(
                `Pick a variant for ${part.child.name}.`,
                ORDERS_ERROR_CODES.GROUP_VARIANT_REQUIRED,
                { productId: box.id, partId: part.child.id, variantIds: variants },
            );
        }
        if (choice && !variants.includes(choice)) {
            throw AppError.badRequest(
                `That variant does not belong to ${part.child.name}.`,
                ORDERS_ERROR_CODES.VARIANT_NOT_FOUND,
                { productId: box.id, partId: part.child.id, variantId: choice },
            );
        }
    }
}

/** The variant picked for a part, or null. */
function choiceFor(choices: readonly BasketPartChoice[], partId: string): string | null {
    return choices.find((c) => c.productId === partId)?.variantId ?? null;
}

/** Collaborators that live in other modules, injected at bootstrap. All optional. */
export interface OrderWriteRepositoryDeps {
    /** Freezes each line's tax onto the order. Without it, lines carry no tax snapshot. */
    lineTax?: ILineTaxQuoter | undefined;
    /** Prices coupons and automatic discounts and keeps a coupon's life in step with the order. */
    discounts?: IDiscountPricing | undefined;
}

export class OrderWriteRepository {
    constructor(
        private readonly prisma: PrismaClient,
        private readonly deps: OrderWriteRepositoryDeps = {},
    ) { }

    /**
     * The warehouse an organization's orders ship from, and the active shipping
     * rates for a market, loaded once so every line of a basket is priced from the
     * same picture. The warehouse is the organization's default, else the
     * platform's default, else any active one the organization could use, always
     * one located in a country of the market.
     */
    private async loadShippingContext(
        organizationId: string | null,
        marketId: string | null,
    ): Promise<{ warehouseId: string | null; rates: ShippingRateRow[] }> {
        if (!marketId) return { warehouseId: null, rates: [] };
        // Only a warehouse in one of the market's countries can ship for it: a US order is
        // never shipped from a Kolkata warehouse. With none, rates tied to a warehouse do not
        // apply and only the ones for any warehouse do.
        const countries = (
            await this.prisma.marketCountry.findMany({ where: { marketId }, select: { countryCode: true } })
        ).map((c) => c.countryCode.toUpperCase());
        const warehouse = countries.length === 0 ? null : await this.prisma.warehouse.findFirst({
            where: {
                isActive: true,
                archivedAt: null,
                countryCode: { in: countries },
                OR: organizationId ? [{ organizationId }, { organizationId: null }] : [{ organizationId: null }],
            },
            // The organization's own before the platform's; a default before the rest.
            orderBy: [
                { organizationId: { sort: 'desc', nulls: 'last' } },
                { isDefault: 'desc' },
                { createdAt: 'asc' },
            ],
            select: { id: true },
        });
        const rows = await this.prisma.shippingRate.findMany({
            where: { marketId, isActive: true, archivedAt: null },
            select: {
                id: true, marketId: true, warehouseId: true, providerName: true, productId: true,
                category: true, amount: true, perUnit: true, priority: true,
            },
        });
        return { warehouseId: warehouse?.id ?? null, rates: rows };
    }

    /**
     * What a buyer would be quoted right now, with no side effects: no hold,
     * no order row. Uses the same product, window, price and stock rules as
     * `placeOrder` (the same helpers), so a quote and the checkout that follows
     * it cannot disagree about whether something is for sale or what it costs.
     *
     * Differences from checkout, on purpose: a drop that is closed or not yet
     * open, and a sold-out drop, are *answers* here (`availability`), not
     * errors, so the screen can show the price next to "Sold out". An unknown
     * drop (404) and a drop with no price in the market (400) still throw:
     * there is nothing to quote.
     */
    async quote(params: {
        productId: string;
        variantId: string | null;
        marketId: string | null;
        /** How many units the buyer wants; the quote says whether that many are free. Default 1. */
        quantity?: number;
        /** Box only: the variant picked for each part. */
        parts?: BasketPartChoice[] | null;
        now: Date;
    } & MarketHints): Promise<QuoteSaleResult> {
        const product = await this.loadSellableProduct(params.productId);
        if (product.kind === 'GROUP') return this.quoteBox(params, product);
        const price = await this.findCurrentPrice(params);

        const base = {
            productId: product.id,
            variantId: params.variantId,
            marketId: price.marketId,
            currency: price.market.currency as string,
            unitPrice: price.amount ?? new Prisma.Decimal(0),
        };

        const wanted = Math.max(params.quantity ?? 1, 1);
        // Shipping is part of the answer even when the drop is sold out or closed, so
        // the screen can show the whole price next to "Sold out".
        const shippingContext = await this.loadShippingContext(product.organizationId, price.marketId);
        const shippingAmount = shippingForLine(
            resolveShippingRate(shippingContext.rates, {
                productId: product.id,
                category: product.category,
                warehouseId: shippingContext.warehouseId,
            }),
            wanted,
        );
        const closed = saleWindowProblem(product, params.now);
        if (closed) {
            return { ...base, availability: 'NOT_ON_SALE', unavailableReason: closed.reason, availableUnits: 0, shippingAmount };
        }
        const free = await this.prisma.sku.findMany({
            where: availableSkuWhere(params, params.now),
            select: { id: true },
            take: wanted,
        });
        // Asking for three with two free is "sold out" for that basket; the count says by how much.
        return free.length >= wanted
            ? { ...base, availability: 'IN_STOCK', unavailableReason: null, availableUnits: free.length, shippingAmount }
            : { ...base, availability: 'SOLD_OUT', unavailableReason: 'SOLD_OUT', availableUnits: free.length, shippingAmount };
    }

    /** The drop, or a 404 when it is missing, switched off or archived. */
    private async loadSellableProduct(productId: string): Promise<PurchasableProduct> {
        const product = (await this.prisma.drop.findUnique({
            where: { id: productId },
            select: {
                id: true,
                name: true,
                status: true,
                isActive: true,
                archivedAt: true,
                organizationId: true,
                category: true,
                collectionId: true,
                artistId: true,
                releaseStart: true,
                releaseEnd: true,
                kind: true,
                totalSupply: true,
            },
        })) as PurchasableProduct | null;

        if (!product || !product.isActive || product.archivedAt !== null) {
            throw AppError.notFound('Drop not found.', ORDERS_ERROR_CODES.NOT_FOUND);
        }
        return product;
    }

    /**
     * The price row in force for this drop (and variant, and market when one is
     * given). Regional pricing is fixed per market, never converted: a market
     * the drop has no price row for is not a market it is sold in, and falling
     * back to another market's number would charge someone in the wrong
     * currency. Prices are versioned (v3.1), so "the price" is the row whose
     * effective window contains `now`, newest first.
     */
    private async findCurrentPrice(params: {
        productId: string;
        variantId: string | null;
        marketId: string | null;
        now: Date;
    } & MarketHints) {
        // An explicit market is used as given. Without one, the server picks by
        // rule (see domain/market-resolution.ts) instead of "newest row wins".
        const marketId = params.marketId ?? (await this.resolveMarketId(params));
        const price = await this.prisma.dropPrice.findFirst({
            where: {
                dropId: params.productId,
                // A variant's own price wins, but a drop-level price (no
                // variant) covers every variant that has none of its own.
                AND: [priceVariantWhere(params.variantId)],
                status: 'ACTIVE',
                effectiveFrom: { lte: params.now },
                OR: [{ effectiveTo: null }, { effectiveTo: { gt: params.now } }],
                ...(marketId ? { marketId } : {}),
            },
            select: {
                amount: true,
                isFree: true,
                costOfGoods: true,
                marketId: true,
                market: { select: { id: true, currency: true } },
            },
            orderBy: [
                { variantId: { sort: 'desc', nulls: 'last' } },
                { effectiveFrom: 'desc' },
                { updatedAt: 'desc' },
            ],
        });

        if (!price || (!price.isFree && price.amount === null)) {
            throw AppError.badRequest(
                'This drop has no price for your market.',
                ORDERS_ERROR_CODES.NO_PRICE,
                { marketId },
            );
        }
        return price;
    }

    /**
     * The market to price in when the app sent none. `null` means the drop has
     * no active price at all; the lookup below then fails with NO_PRICE.
     */
    private async resolveMarketId(params: {
        productId: string;
        variantId: string | null;
        now: Date;
    } & MarketHints): Promise<string | null> {
        const rows = await this.prisma.dropPrice.findMany({
            where: {
                dropId: params.productId,
                AND: [priceVariantWhere(params.variantId)],
                status: 'ACTIVE',
                effectiveFrom: { lte: params.now },
                OR: [{ effectiveTo: null }, { effectiveTo: { gt: params.now } }],
                market: { isActive: true, archivedAt: null },
            },
            select: { marketId: true },
            distinct: ['marketId'],
        });
        const pricedMarketIds = rows.map((r) => r.marketId).filter((id): id is string => !!id);
        return this.pickMarket(pricedMarketIds, params);
    }

    /**
     * One market for a whole basket. Every line must be sold in it, because a
     * single charge has a single currency: the market is picked from the markets
     * ALL lines are priced in. No common market → the basket cannot be bought as
     * one order, and the buyer is told which items to split.
     */
    private async resolveSharedMarketId(
        lines: BasketLine[],
        params: { now: Date } & MarketHints,
    ): Promise<string | null> {
        const perLine = await Promise.all(
            lines.map(async (line) => {
                const rows = await this.prisma.dropPrice.findMany({
                    where: {
                        dropId: line.productId,
                        AND: [priceVariantWhere(line.variantId)],
                        status: 'ACTIVE',
                        effectiveFrom: { lte: params.now },
                        OR: [{ effectiveTo: null }, { effectiveTo: { gt: params.now } }],
                        market: { isActive: true, archivedAt: null },
                    },
                    select: { marketId: true },
                    distinct: ['marketId'],
                });
                return new Set(rows.map((r) => r.marketId).filter((id): id is string => !!id));
            }),
        );
        const common = [...(perLine[0] ?? new Set<string>())].filter((id) =>
            perLine.every((set) => set.has(id)),
        );
        if (common.length === 0) {
            // A line with no price anywhere reports the plain NO_PRICE; otherwise
            // the items simply have no market in common.
            const unpriced = lines.find((_, i) => (perLine[i]?.size ?? 0) === 0);
            if (unpriced) return null;
            throw AppError.badRequest(
                'These items are not all sold in the same market. Buy them in separate orders.',
                ORDERS_ERROR_CODES.NO_PRICE,
                { productIds: lines.map((l) => l.productId) },
            );
        }
        return this.pickMarket(common, params);
    }

    /** Chooses among markets the item(s) are priced in; see chooseMarket. */
    private async pickMarket(
        pricedMarketIds: string[],
        params: MarketHints,
    ): Promise<string | null> {
        // One market (or none): nothing to decide, skip the other lookups.
        if (pricedMarketIds.length <= 1) return pricedMarketIds[0] ?? null;

        const [buyer, addresses, fallback] = await Promise.all([
            params.buyerId
                ? this.prisma.user.findUnique({
                    where: { id: params.buyerId },
                    select: { preferredMarketId: true },
                })
                : null,
            params.buyerId
                ? this.prisma.address.findMany({
                    where: {
                        userId: params.buyerId,
                        id: { in: [params.billingAddressId, params.shippingAddressId].filter((x): x is string => !!x) },
                        isActive: true,
                        archivedAt: null,
                    },
                    select: { id: true, countryCode: true },
                })
                : [],
            this.prisma.market.findFirst({
                where: { isDefault: true, isActive: true, archivedAt: null },
                select: { id: true },
            }),
        ]);

        // Billing first: it is the country the sale is taxed in.
        const countryOf = (id: string | null | undefined) =>
            id ? addresses.find((a) => a.id === id)?.countryCode ?? null : null;
        const countries = [countryOf(params.billingAddressId), countryOf(params.shippingAddressId)]
            .filter((c): c is string => !!c);
        const byCountry = countries.length
            ? await this.prisma.marketCountry.findMany({
                where: { countryCode: { in: countries } },
                select: { countryCode: true, marketId: true },
            })
            : [];

        const chosen = chooseMarket({
            pricedMarketIds,
            preferredMarketId: buyer?.preferredMarketId ?? null,
            addressMarketIds: countries.map((c) => byCountry.find((m) => m.countryCode === c)?.marketId ?? null),
            defaultMarketId: fallback?.id ?? null,
        });
        if (chosen) return chosen.marketId;
        // Priced in several markets, none of them the buyer's: refuse rather
        // than charge in a currency they did not choose. The app should send
        // `marketId` (GET /markets) for a buyer the server cannot place.
        throw AppError.badRequest(
            'This drop is sold in several markets. Choose a market.',
            ORDERS_ERROR_CODES.NO_PRICE,
            { marketIds: pricedMarketIds },
        );
    }

    // ── Boxes (group drops) — docs/products/group-drops.md ─────────────────

    /** A box's parts, in order, with each part's active variants. */
    private async loadGroupParts(groupId: string): Promise<GroupPartRow[]> {
        return this.prisma.dropGroupItem.findMany({
            where: { groupId },
            orderBy: { position: 'asc' },
            select: {
                quantity: true,
                child: {
                    select: {
                        id: true,
                        name: true,
                        isActive: true,
                        archivedAt: true,
                        dropVariants: { where: { archivedAt: null, isActive: true }, select: { id: true } },
                    },
                },
            },
        });
    }

    /**
     * Splits `boxes` boxes into one priced line per part. The box price is shared
     * across the parts by their own prices in the same market (see
     * domain/group-price.ts); a part with no price there still gets a share.
     */
    private async splitBox(input: {
        box: PurchasableProduct;
        boxPrice: Prisma.Decimal;
        boxes: number;
        parts: GroupPartRow[];
        choices: readonly BasketPartChoice[];
        priceOf: (productId: string, variantId: string | null) => Promise<CurrentPrice>;
    }): Promise<SplitPart[]> {
        const own = await Promise.all(
            input.parts.map((part) =>
                input.priceOf(part.child.id, choiceFor(input.choices, part.child.id)).catch(() => null),
            ),
        );
        const shares = splitGroupPrice(
            toMinorUnits(input.boxPrice),
            input.parts.map((part, i) => ({
                quantity: part.quantity,
                unitMinor: own[i]?.amount ? toMinorUnits(own[i]!.amount!) : null,
            })),
        );
        return input.parts.map((part, i) => {
            const quantity = part.quantity * input.boxes;
            const subtotal = fromMinorUnits(shares[i]!.shareMinor * input.boxes);
            return {
                productId: part.child.id,
                variantId: choiceFor(input.choices, part.child.id),
                quantity,
                // Exact when the share divides by the part's units; otherwise rounded,
                // and the subtotal (what is charged) stays exact.
                unitPrice: fromMinorUnits(shares[i]!.shareMinor).dividedBy(part.quantity).toDecimalPlaces(2),
                subtotal,
                costOfGoods: own[i]?.costOfGoods ?? null,
            };
        });
    }

    /**
     * Boxes of this box drop taken right now: paid orders that are not cancelled
     * or refunded, and unpaid orders that still hold units. Part lines of one box
     * entry share a `groupKey`, so each entry counts once.
     */
    private async boxesTaken(
        db: Prisma.TransactionClient | PrismaClient,
        groupId: string,
        now: Date,
    ): Promise<number> {
        const [row] = await db.$queryRaw<{ boxes: bigint | number | null }[]>(Prisma.sql`
            SELECT COALESCE(SUM(g.qty), 0) AS boxes FROM (
                SELECT DISTINCT ol."groupKey", ol."groupQuantity" AS qty
                FROM "OrderLine" ol
                JOIN "Order" o ON o."id" = ol."orderId"
                WHERE ol."groupDropId" = ${groupId}::uuid
                  AND (o."status" IN ('PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED')
                       OR (o."status" = 'PENDING_PAYMENT' AND EXISTS (
                           SELECT 1 FROM "InventoryReservation" r
                           WHERE r."orderId" = o."id" AND r."status" = 'HELD'
                             AND r."expiresAt" > ${now.toISOString()}::timestamp)))
            ) g
        `);
        return Number(row?.boxes ?? 0);
    }

    /**
     * The box cap, inside the checkout transaction. The box's own row is locked
     * first, so two checkouts of the same box are counted one after the other
     * and cannot both take the last box.
     */
    private async assertBoxesLeft(
        tx: Prisma.TransactionClient,
        basket: BasketLine[],
        products: Map<string, PurchasableProduct>,
        now: Date,
    ): Promise<void> {
        const wanted = new Map<string, number>();
        for (const line of basket) {
            if (products.get(line.productId)?.kind !== 'GROUP') continue;
            wanted.set(line.productId, (wanted.get(line.productId) ?? 0) + line.quantity);
        }
        for (const groupId of [...wanted.keys()].sort()) {
            await tx.$queryRaw(Prisma.sql`SELECT "id" FROM "Drop" WHERE "id" = ${groupId}::uuid FOR UPDATE`);
            const box = products.get(groupId)!;
            const taken = await this.boxesTaken(tx, groupId, now);
            const asked = wanted.get(groupId)!;
            if (taken + asked > box.totalSupply) {
                const left = Math.max(box.totalSupply - taken, 0);
                throw AppError.conflict(
                    left === 0
                        ? 'Every box is sold or being bought right now.'
                        : `Only ${left} of the ${asked} boxes you asked for are available.`,
                    ORDERS_ERROR_CODES.OUT_OF_STOCK,
                    { productId: groupId, requested: asked, available: left },
                );
            }
        }
    }

    /**
     * The quote for a box: its price, the boxes that can be bought now (the box
     * cap and every part's free units), the box's shipping, and the price split.
     */
    private async quoteBox(
        params: {
            productId: string;
            marketId: string | null;
            quantity?: number;
            parts?: BasketPartChoice[] | null;
            now: Date;
        } & MarketHints,
        product: PurchasableProduct,
    ): Promise<QuoteSaleResult> {
        const price = await this.findCurrentPrice({ ...params, variantId: null });
        const boxes = Math.max(params.quantity ?? 1, 1);
        const parts = await this.loadGroupParts(product.id);
        const choices = params.parts ?? [];
        const split = await this.splitBox({
            box: product,
            boxPrice: price.amount ?? new Prisma.Decimal(0),
            boxes,
            parts,
            choices,
            priceOf: (productId, variantId) =>
                this.findCurrentPrice({ ...params, productId, variantId, marketId: price.marketId }),
        });
        const shippingContext = await this.loadShippingContext(product.organizationId, price.marketId);
        const shippingAmount = shippingForLine(
            resolveShippingRate(shippingContext.rates, {
                productId: product.id,
                category: product.category,
                warehouseId: shippingContext.warehouseId,
            }),
            boxes,
        );
        const base = {
            productId: product.id,
            variantId: null,
            marketId: price.marketId,
            currency: price.market.currency as string,
            unitPrice: price.amount ?? new Prisma.Decimal(0),
            shippingAmount,
            parts: split.map((p) => ({
                productId: p.productId,
                variantId: p.variantId,
                quantity: p.quantity,
                subtotal: p.subtotal,
            })),
        };
        const closed = saleWindowProblem(product, params.now);
        const unusable = parts.some((p) => !p.child.isActive || p.child.archivedAt !== null);
        if (closed || unusable || parts.length === 0) {
            return {
                ...base,
                availability: 'NOT_ON_SALE',
                unavailableReason: closed?.reason ?? 'NOT_PUBLISHED',
                availableUnits: 0,
            };
        }
        // Boxes left under the cap, then as many as every part's free units allow.
        let available = Math.max(product.totalSupply - (await this.boxesTaken(this.prisma, product.id, params.now)), 0);
        for (const part of parts) {
            if (available === 0) break;
            const free = await this.prisma.sku.count({
                where: availableSkuWhere(
                    { productId: part.child.id, variantId: choiceFor(choices, part.child.id) },
                    params.now,
                ),
                take: boxes * part.quantity,
            });
            available = Math.min(available, Math.floor(free / part.quantity));
        }
        available = Math.min(available, boxes);
        return available >= boxes
            ? { ...base, availability: 'IN_STOCK', unavailableReason: null, availableUnits: available }
            : { ...base, availability: 'SOLD_OUT', unavailableReason: 'SOLD_OUT', availableUnits: available };
    }

    /**
     * Creates one order for a basket and holds every unit it needs, atomically.
     *
     * Atomic means all or nothing: the order, its lines and every hold are
     * written in ONE transaction, and a line that cannot be fully reserved
     * throws, which rolls the lot back. There is never an order holding some of
     * a basket's units, and never units held for an order that does not exist.
     *
     * Overselling is prevented by the unit selection itself. Each line takes its
     * units with `SELECT … FOR UPDATE SKIP LOCKED`: a unit another checkout is
     * in the middle of taking is skipped (not waited for, so two baskets can
     * never deadlock on each other), and two concurrent buyers of the last units
     * of a drop are each handed different ones, or one is told it is sold out.
     * A row lock held to the end of this transaction is what a rival's `SKIP
     * LOCKED` sees; a rival that starts after we commit sees our reservation.
     * Holds are written line by line so a later line of the same basket cannot
     * pick a unit an earlier line already took.
     *
     * Rules checked before anything is written: every drop is on sale; all lines
     * belong to one organization (one charge goes to one gateway account); all
     * lines are priced in one market, so the basket has one currency.
     */
    async placeOrder(params: PlaceOrderParams): Promise<PlaceOrderResult> {
        const basket = normaliseBasket(params.lines);
        if (basket.length === 0) {
            throw AppError.badRequest('Add at least one item.', ORDERS_ERROR_CODES.NOT_PURCHASABLE);
        }

        const products = new Map<string, PurchasableProduct>();
        for (const line of basket) {
            if (products.has(line.productId)) continue;
            const product = await this.loadSellableProduct(line.productId);
            const closed = saleWindowProblem(product, params.now);
            if (closed) {
                throw AppError.badRequest(closed.message, ORDERS_ERROR_CODES.NOT_PURCHASABLE, {
                    ...closed.details,
                    productId: line.productId,
                });
            }
            products.set(line.productId, product);
        }

        const organizationIds = new Set([...products.values()].map((p) => p.organizationId));
        if (organizationIds.size > 1) {
            throw AppError.badRequest(
                'These items are sold by different brands. Buy them in separate orders.',
                BASKET_ERROR_CODES.MIXED_ORGANIZATIONS,
                { productIds: [...products.keys()] },
            );
        }
        const organizationId = [...organizationIds][0] ?? null;

        // A box line names the box; check the part choices before anything is priced.
        const boxParts = new Map<string, GroupPartRow[]>();
        for (const line of basket) {
            const product = products.get(line.productId)!;
            if (product.kind !== 'GROUP') {
                if (line.parts && line.parts.length > 0) {
                    throw AppError.badRequest(
                        '`parts` is only for a box.',
                        ORDERS_ERROR_CODES.GROUP_PART_INVALID,
                        { productId: line.productId },
                    );
                }
                continue;
            }
            if (!boxParts.has(product.id)) boxParts.set(product.id, await this.loadGroupParts(product.id));
            resolvePartChoices(product, boxParts.get(product.id)!, line);
        }

        // One market for the whole basket (a box is priced by its own price), then
        // each line priced in it. A box becomes one entry per part.
        const marketId = params.marketId ?? (await this.resolveSharedMarketId(basket, params));
        const priceOf = (productId: string, variantId: string | null) =>
            this.findCurrentPrice({
                productId,
                variantId,
                marketId,
                now: params.now,
                buyerId: params.buyerId,
                shippingAddressId: params.shippingAddressId,
                billingAddressId: params.billingAddressId,
            });
        const priced: PricedEntry[] = [];
        for (const line of basket) {
            const product = products.get(line.productId)!;
            const price = await priceOf(line.productId, line.variantId);
            if (product.kind !== 'GROUP') {
                const unitPrice = price.amount ?? new Prisma.Decimal(0);
                const subtotal = unitPrice.times(line.quantity);
                priced.push({
                    line, position: priced.length + 1, price, unitPrice, subtotal, lineTotal: subtotal,
                    target: product, group: null,
                });
                continue;
            }
            const groupKey = randomUUID();
            const split = await this.splitBox({
                box: product,
                boxPrice: price.amount ?? new Prisma.Decimal(0),
                boxes: line.quantity,
                parts: boxParts.get(product.id)!,
                choices: line.parts ?? [],
                priceOf,
            });
            for (const [index, part] of split.entries()) {
                priced.push({
                    line: { productId: part.productId, variantId: part.variantId, quantity: part.quantity },
                    position: priced.length + 1,
                    // The box's price row decides market and currency; cost of goods is the part's own.
                    price: { ...price, costOfGoods: part.costOfGoods },
                    unitPrice: part.unitPrice,
                    subtotal: part.subtotal,
                    lineTotal: part.subtotal,
                    target: product,
                    group: {
                        dropId: product.id,
                        name: product.name,
                        key: groupKey,
                        quantity: line.quantity,
                        boxPrice: price.amount ?? new Prisma.Decimal(0),
                        first: index === 0,
                    },
                });
            }
        }
        const currency = priced[0]!.price.market.currency;

        // Tax and shipping are worked out NOW, per line, and frozen onto the line.
        // Everything after this reads the snapshot, never the live rules, so a later
        // price, tax or shipping change cannot touch an order that was placed.
        const billing = params.billingAddressId
            ? await this.prisma.address.findFirst({
                where: { id: params.billingAddressId, userId: params.buyerId, isActive: true, archivedAt: null },
                select: { countryCode: true, state: true },
            })
            : null;
        const taxes: (LineTaxSnapshot | null)[] = this.deps.lineTax
            ? await this.deps.lineTax.quoteLines({
                countryCode: billing?.countryCode ?? null,
                stateCode: billing?.state ?? null,
                currency,
                lines: priced.map((p) => ({
                    productId: p.line.productId,
                    unitPrice: p.unitPrice.toFixed(2),
                    quantity: p.line.quantity,
                })),
            })
            : priced.map(() => null);
        const shippingContext = await this.loadShippingContext(organizationId, priced[0]!.price.marketId);

        const preFinals = priced.map((p, index) => {
            const tax = taxes[index] ?? null;
            // A box ships as one parcel: its rate is the box's own, charged on its
            // first part line for the number of boxes. Its other part lines ship free.
            const rate = p.group && !p.group.first
                ? null
                : resolveShippingRate(shippingContext.rates, {
                    productId: p.target.id,
                    category: p.target.category,
                    warehouseId: shippingContext.warehouseId,
                });
            const shippingAmount = shippingForLine(rate, p.group ? p.group.quantity : p.line.quantity);
            return {
                ...p,
                lineId: randomUUID(),
                tax,
                rate,
                shippingAmount,
                // Tax is inside the subtotal; shipping is on top of it.
                lineTotal: p.subtotal.plus(shippingAmount),
            };
        });

        // Discounts: the coupon (validated for real here) and the automatic ones, worked out
        // in integer minor units and frozen onto the lines like tax and shipping.
        const discountQuote: DiscountQuote | null = this.deps.discounts
            ? await this.deps.discounts.quote({
                buyerId: params.buyerId,
                marketId: priced[0]!.price.marketId!,
                currency,
                couponCode: params.couponCode ?? null,
                now: params.now,
                // A box's part lines are matched as the box, so an offer on the box applies.
                lines: preFinals.map((p) => ({
                    lineId: p.lineId,
                    productId: p.target.id,
                    collectionId: p.target.collectionId,
                    artistId: p.target.artistId,
                    category: p.target.category,
                    quantity: p.line.quantity,
                    unitMinor: toMinorUnits(p.unitPrice),
                    subtotalMinor: toMinorUnits(p.subtotal),
                    shippingMinor: toMinorUnits(p.shippingAmount),
                })),
            })
            : null;
        const finals = preFinals.map((p) => {
            const alloc = discountQuote?.perLine.find((l) => l.lineId === p.lineId);
            if (!alloc || (alloc.amountMinor === 0 && alloc.shippingMinor === 0)) {
                return { ...p, itemDiscount: new Prisma.Decimal(0), discountAmount: new Prisma.Decimal(0) };
            }
            const itemDiscount = fromMinorUnits(alloc.amountMinor);
            const discountAmount = fromMinorUnits(alloc.amountMinor + alloc.shippingMinor);
            // The tax inside the price is recomputed on what is actually paid for the goods.
            const tax = p.tax && alloc.amountMinor > 0
                ? { ...p.tax, taxAmount: taxInNet(p.subtotal.minus(itemDiscount), p.tax.taxRate).toFixed(2) }
                : p.tax;
            return {
                ...p,
                tax,
                itemDiscount,
                discountAmount,
                // lineTotal = subtotal + shipping - discount (item part and waived shipping).
                lineTotal: p.subtotal.plus(p.shippingAmount).minus(discountAmount),
            };
        });
        const amount = finals.reduce((sum, p) => sum.plus(p.lineTotal), new Prisma.Decimal(0));
        const subtotalAmount = finals.reduce((sum, p) => sum.plus(p.subtotal), new Prisma.Decimal(0));
        const taxAmount = finals.reduce((sum, p) => sum.plus(p.tax?.taxAmount ?? 0), new Prisma.Decimal(0));
        const shippingTotal = finals.reduce((sum, p) => sum.plus(p.shippingAmount), new Prisma.Decimal(0));
        const discountTotal = finals.reduce((sum, p) => sum.plus(p.discountAmount), new Prisma.Decimal(0));
        if (amount.lte(0) && discountTotal.gt(0)) {
            // Stripe cannot charge nothing; a free order is not supported (docs/orders/discounts-design.md).
            throw AppError.badRequest(
                'This discount would make the order free, which is not supported. Try a smaller discount.',
                'DISCOUNT_COVERS_TOTAL',
            );
        }
        // Units, not basket lines: a box counts every unit of every part.
        const totalUnits = priced.reduce((sum, p) => sum + p.line.quantity, 0);
        const expiresAt = new Date(params.now.getTime() + params.holdSeconds * 1000);
        const nowSql = params.now.toISOString();

        try {
            return await this.prisma.$transaction(async (tx) => {
                await this.assertBoxesLeft(tx, basket, products, params.now);
                const orderId = randomUUID();
                const first = finals[0]!;
                await tx.order.create({
                    data: {
                        id: orderId,
                        buyerId: params.buyerId,
                        // Legacy single-item columns mirror the first line, so readers that
                        // predate order lines keep working. Real data is in OrderLine.
                        productId: first.line.productId,
                        variantId: first.line.variantId,
                        // Left null until settlement: the order does not own a
                        // unit while it is only holding one.
                        skuId: null,
                        quantity: totalUnits,
                        unitPrice: first.unitPrice,
                        organizationId,
                        marketId: first.price.marketId,
                        status: 'PENDING_PAYMENT',
                        amount,
                        subtotalAmount,
                        taxAmount,
                        shippingAmount: shippingTotal,
                        discountAmount: discountTotal,
                        currency,
                        gateway: 'STRIPE',
                        termsAcceptedAt: params.termsAccepted ? params.now : null,
                        checkoutKey: basketKey(basket, params.marketId, params.couponCode ?? null),
                        clientRequestKey: params.clientRequestKey ?? null,
                        placedAt: params.now,
                        updatedAt: params.now,
                    },
                });
                await recordStatusChange(tx, {
                    orderId, from: null, to: 'PENDING_PAYMENT', source: 'CHECKOUT',
                    actorId: params.buyerId, at: params.now,
                });

                const placed: PlacedLine[] = [];
                for (const p of finals) {
                    const lineId = p.lineId;
                    await tx.orderLine.create({
                        data: {
                            id: lineId,
                            orderId,
                            position: p.position,
                            productId: p.line.productId,
                            variantId: p.line.variantId,
                            quantity: p.line.quantity,
                            unitPrice: p.unitPrice,
                            subtotal: p.subtotal,
                            taxRate: p.tax ? new Prisma.Decimal(p.tax.taxRate) : new Prisma.Decimal(0),
                            taxAmount: p.tax ? new Prisma.Decimal(p.tax.taxAmount) : new Prisma.Decimal(0),
                            hsnCode: p.tax?.hsnCode ?? null,
                            shippingAmount: p.shippingAmount,
                            discountAmount: p.discountAmount,
                            lineTotal: p.lineTotal,
                            warehouseId: p.rate ? shippingContext.warehouseId : null,
                            snapshot: {
                                marketId: p.price.marketId,
                                discount: p.discountAmount.gt(0)
                                    ? {
                                        itemAmount: p.itemDiscount.toFixed(2),
                                        shippingWaived: p.discountAmount.minus(p.itemDiscount).toFixed(2),
                                    }
                                    : null,
                                tax: p.tax
                                    ? { taxType: p.tax.taxType, configurationId: p.tax.configurationId }
                                    : null,
                                shipping: p.rate ? shippingSnapshotOf(p.rate, shippingContext.warehouseId) : null,
                                group: p.group
                                    ? {
                                        dropId: p.group.dropId,
                                        name: p.group.name,
                                        boxPrice: p.group.boxPrice.toFixed(2),
                                        boxes: p.group.quantity,
                                        share: p.subtotal.toFixed(2),
                                    }
                                    : null,
                            } as unknown as Prisma.InputJsonValue,
                            groupDropId: p.group?.dropId ?? null,
                            groupKey: p.group?.key ?? null,
                            groupQuantity: p.group?.quantity ?? null,
                            createdAt: params.now,
                        },
                    });

                    // The units this line needs. SKIP LOCKED: see the method comment.
                    const units = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`
                        SELECT s."id" FROM "Sku" s
                        WHERE s."productId" = ${p.line.productId}::uuid
                          ${p.line.variantId ? Prisma.sql`AND s."variantId" = ${p.line.variantId}::uuid` : Prisma.empty}
                          AND s."isActive" = true
                          AND s."archivedAt" IS NULL
                          AND s."claimedStatus" = 'UNCLAIMED'
                          AND s."resaleBlocked" = false
                          AND NOT EXISTS (SELECT 1 FROM "Order" o WHERE o."skuId" = s."id")
                          AND NOT EXISTS (
                              SELECT 1 FROM "InventoryReservation" r
                              WHERE r."skuId" = s."id"
                                AND (r."status" = 'COMMITTED'
                                     OR (r."status" = 'HELD' AND r."expiresAt" > ${nowSql}::timestamp))
                          )
                        ORDER BY s."serialNumber" ASC
                        LIMIT ${p.line.quantity}
                        FOR UPDATE OF s SKIP LOCKED
                    `);
                    if (units.length < p.line.quantity) {
                        // Throwing rolls back the order, every line and every hold made so far.
                        throw AppError.conflict(
                            p.line.quantity === 1
                                ? 'Every unit of this drop is sold or being bought right now.'
                                : `Only ${units.length} of the ${p.line.quantity} units you asked for are available.`,
                            ORDERS_ERROR_CODES.OUT_OF_STOCK,
                            {
                                productId: p.line.productId,
                                variantId: p.line.variantId,
                                requested: p.line.quantity,
                                available: units.length,
                            },
                        );
                    }

                    const reservationIds: string[] = [];
                    for (const unit of units) {
                        const reservationId = randomUUID();
                        await tx.inventoryReservation.create({
                            data: {
                                id: reservationId,
                                orderId,
                                orderLineId: lineId,
                                skuId: unit.id,
                                status: 'HELD',
                                expiresAt,
                                createdAt: params.now,
                            },
                        });
                        reservationIds.push(reservationId);
                    }
                    placed.push({
                        lineId,
                        position: p.position,
                        productId: p.line.productId,
                        variantId: p.line.variantId,
                        quantity: p.line.quantity,
                        unitPrice: p.unitPrice,
                        subtotal: p.subtotal,
                        taxAmount: p.tax ? new Prisma.Decimal(p.tax.taxAmount) : new Prisma.Decimal(0),
                        shippingAmount: p.shippingAmount,
                        discountAmount: p.discountAmount,
                        lineTotal: p.lineTotal,
                        costOfGoods: p.price.costOfGoods,
                        skuIds: units.map((u) => u.id),
                        reservationIds,
                        group: p.group ? { dropId: p.group.dropId, key: p.group.key, quantity: p.group.quantity } : null,
                    });
                }

                // Belt and braces: no unit may end up with two live holds. The row locks
                // above make this unreachable through checkout; a legacy path that does
                // not take them would trip it here instead of overselling.
                const allSkuIds = placed.flatMap((l) => l.skuIds);
                const crowded = await tx.inventoryReservation.groupBy({
                    by: ['skuId'],
                    where: {
                        skuId: { in: allSkuIds },
                        OR: [{ status: 'COMMITTED' }, { status: 'HELD', expiresAt: { gt: params.now } }],
                    },
                    _count: { _all: true },
                    having: { skuId: { _count: { gt: 1 } } },
                });
                if (crowded.length > 0) {
                    throw AppError.conflict(
                        'Someone else took one of these units a moment ago. Try again.',
                        ORDERS_ERROR_CODES.OUT_OF_STOCK,
                    );
                }

                // Last, so a coupon limit lost to a concurrent buyer rolls the whole order back.
                if (this.deps.discounts && discountQuote && discountQuote.totalMinor + discountQuote.shippingWaivedMinor > 0) {
                    await this.deps.discounts.reserve(tx, {
                        orderId,
                        buyerId: params.buyerId,
                        currency,
                        quote: discountQuote,
                        expiresAt,
                        now: params.now,
                    });
                }

                await this.snapshotAddresses(tx, {
                    orderId,
                    buyerId: params.buyerId,
                    shippingAddressId: params.shippingAddressId,
                    billingAddressId: params.billingAddressId,
                    now: params.now,
                });

                return {
                    orderId,
                    lines: placed,
                    organizationId,
                    marketId: first.price.marketId,
                    amount,
                    currency,
                    expiresAt,
                };
                // Many sequential queries. Prisma's default 5 s limit is too tight when the
                // database is a network hop away (hosted Postgres): the transaction expired
                // on its last step and the buyer got a 500.
            }, { maxWait: 10_000, timeout: 20_000 });
        } catch (error) {
            // Same client key, raced by a second request: the unique index decided.
            if (
                error instanceof Prisma.PrismaClientKnownRequestError &&
                error.code === 'P2002' &&
                String(error.meta?.target ?? '').includes('clientRequestKey')
            ) {
                throw AppError.conflict(
                    'This checkout was already submitted.',
                    BASKET_ERROR_CODES.CHECKOUT_KEY_REUSED,
                );
            }
            throw error;
        }
    }

    /**
     * Settlement: the order becomes PAID and every unit it holds becomes its own.
     *
     * Returns false — and the payments module parks the money for review —
     * when the order is no longer waiting for payment, or any unit now belongs
     * to someone else. In both cases **nothing is committed**: the units are
     * committed all together or not at all, in one transaction.
     *
     *   - The order is checked *first*. Committing the holds of an order that
     *     was already cancelled would lock its units off sale forever.
     *   - Every unit is locked (in id order, so two settlements cannot deadlock),
     *     then checked for another owner. A late payment on an expired hold must
     *     not commit a unit a newer checkout has taken — the same piece sold twice.
     *
     * A hold that expired (even one the sweeper already RELEASED) is still
     * honoured when nobody else has taken the unit: the buyer paid, the piece
     * is free, and refunding them instead helps no one. The unpaid-order
     * grace period (UNPAID_ORDER_GRACE_SECONDS) is what keeps the order
     * PENDING_PAYMENT long enough for that.
     */
    async markPaid(input: { orderId: string; settledAt: Date }): Promise<boolean> {
        try {
            return await this.prisma.$transaction(
                async (tx) => {
                    const order = await tx.order.findFirst({
                        where: { id: input.orderId, status: 'PENDING_PAYMENT' },
                        select: {
                            id: true,
                            buyerId: true,
                            productId: true,
                            variantId: true,
                            lines: {
                                select: { id: true, productId: true, variantId: true, groupDropId: true, groupKey: true },
                            },
                        },
                    });
                    if (!order) return false;

                    const reservations = await tx.inventoryReservation.findMany({
                        where: { orderId: input.orderId },
                        orderBy: [{ skuId: 'asc' }, { createdAt: 'desc' }],
                    });
                    // One reservation per unit: if a unit was re-held, the newest one counts.
                    const bySku = new Map<string, (typeof reservations)[number]>();
                    for (const reservation of reservations) {
                        if (!bySku.has(reservation.skuId)) bySku.set(reservation.skuId, reservation);
                    }
                    // Sorted here, not trusted to the query: every settlement must take its
                    // unit locks in the same order or two of them can deadlock.
                    const units = [...bySku.values()].sort((a, b) => (a.skuId < b.skuId ? -1 : a.skuId > b.skuId ? 1 : 0));
                    if (units.length === 0) return false;

                    const now = new Date();
                    for (const unit of units) {
                        await lockSku(tx, unit.skuId);
                        const taken = await unitTakenByAnotherOrder(tx, {
                            skuId: unit.skuId,
                            orderId: input.orderId,
                            now,
                        });
                        if (taken) {
                            // Let go of our own stale holds; the order stays
                            // PENDING_PAYMENT until the unpaid-order sweep cancels it.
                            await tx.inventoryReservation.updateMany({
                                where: { orderId: input.orderId, status: 'HELD' },
                                data: { status: 'RELEASED' },
                            });
                            return false;
                        }
                    }

                    await tx.inventoryReservation.updateMany({
                        where: { id: { in: units.map((u) => u.id) } },
                        data: { status: 'COMMITTED' },
                    });
                    // An order with exactly one unit also records it on the order itself,
                    // as before: readers that predate order lines still find it there.
                    const singleUnit = units.length === 1 ? units[0]! : null;
                    const updated = await tx.order.updateMany({
                        where: { id: input.orderId, status: 'PENDING_PAYMENT' },
                        data: {
                            status: 'PAID',
                            ...(singleUnit ? { skuId: singleUnit.skuId } : {}),
                            paidAt: input.settledAt,
                            updatedAt: input.settledAt,
                        },
                    });
                    // Cancelled between our read and this write: undo the commit.
                    if (updated.count === 0) throw new SettlementLost();
                    // The coupon was only reserved while the order waited for payment.
                    await this.deps.discounts?.redeem(tx, input.orderId, input.settledAt);

                    // Each committed unit becomes a row of its line (packing and the NFC
                    // claim are tracked per unit). Skipped for holds that predate lines.
                    for (const unit of units) {
                        if (!unit.orderLineId) continue;
                        await tx.orderLineUnit.create({
                            data: {
                                id: randomUUID(),
                                orderLineId: unit.orderLineId,
                                skuId: unit.skuId,
                                reservationId: unit.id,
                                createdAt: input.settledAt,
                            },
                        });
                    }

                    // Bought: it leaves the buyer's cart (docs/mobile-app/cart-api.md).
                    // Same transaction, so a paid item is never still "in the cart".
                    const lines = order.lines.length > 0
                        ? order.lines
                        : [{ id: '', productId: order.productId, variantId: order.variantId, groupDropId: null, groupKey: null }];
                    for (const line of lines) {
                        if (line.groupDropId) continue;
                        await tx.cartItem.deleteMany({
                            where: { userId: order.buyerId, productId: line.productId, variantId: line.variantId },
                        });
                    }
                    // A box is one cart row: the box with the sizes that were bought.
                    const boxes = new Map<string, { dropId: string; parts: BasketPartChoice[] }>();
                    for (const line of lines) {
                        if (!line.groupDropId || !line.groupKey) continue;
                        const box = boxes.get(line.groupKey) ?? { dropId: line.groupDropId, parts: [] };
                        if (line.variantId) box.parts.push({ productId: line.productId, variantId: line.variantId });
                        boxes.set(line.groupKey, box);
                    }
                    for (const box of boxes.values()) {
                        await tx.cartItem.deleteMany({
                            where: { userId: order.buyerId, productId: box.dropId, partsKey: partsKeyOf(box.parts) },
                        });
                    }
                    await recordStatusChange(tx, {
                        orderId: input.orderId, from: 'PENDING_PAYMENT', to: 'PAID', source: 'PAYMENT',
                        at: input.settledAt,
                    });
                    return true;
                },
                { maxWait: 10_000, timeout: 20_000 },
            );
        } catch (error) {
            if (error instanceof SettlementLost) return false;
            throw error;
        }
    }

    /** Payment failed or was abandoned: cancel the order, free the unit. */
    async markFailed(input: { orderId: string; reason: string }): Promise<boolean> {
        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.order.updateMany({
                where: { id: input.orderId, status: 'PENDING_PAYMENT' },
                data: {
                    status: 'CANCELLED',
                    trackingNote: input.reason.slice(0, 500),
                    updatedAt: new Date(),
                },
            });
            if (updated.count > 0) {
                await recordStatusChange(tx, {
                    orderId: input.orderId, from: 'PENDING_PAYMENT', to: 'CANCELLED', source: 'PAYMENT',
                    reason: input.reason, at: new Date(),
                });
            }
            // The hold is released either way. An order that was already
            // cancelled still must not keep a unit off sale.
            await tx.inventoryReservation.updateMany({
                where: { orderId: input.orderId, status: 'HELD' },
                data: { status: 'RELEASED' },
            });
            if (updated.count > 0) {
                await this.deps.discounts?.release(tx, input.orderId, 'PAYMENT_FAILED', new Date());
            }
            return updated.count > 0;
        });
    }

    // ── Refunds, per order line ─────────────────────────────────────────────

    /** The line a refund is about: the named one, or the order's only line. Null if neither applies. */
    private async resolveLine(
        tx: Prisma.TransactionClient,
        orderId: string,
        orderLineId: string | null,
    ): Promise<{ id: string } | null> {
        if (orderLineId) {
            return tx.orderLine.findFirst({ where: { id: orderLineId, orderId }, select: { id: true } });
        }
        const lines = await tx.orderLine.findMany({ where: { orderId }, select: { id: true }, take: 2 });
        return lines.length === 1 ? lines[0]! : null;
    }

    /**
     * Claims `amount` of the refundable balance of a line, and of its order, in one
     * transaction, BEFORE any money moves.
     *
     * The check and the write are the same statement: each `UPDATE` only matches
     * while `refundedAmount + amount <= lineTotal` (and `<= Order.amount`), so two
     * refunds racing for the last of a balance cannot both win, and a refund can
     * never take a line, or an order, past what was charged. Either update missing
     * its row rolls both back and reports which limit was hit.
     *
     * Pair it with `releaseRefund` if the money then fails to move.
     */
    async reserveRefund(input: {
        orderId: string;
        orderLineId: string | null;
        amount: Prisma.Decimal;
    }): Promise<ReserveRefundResult> {
        const amount = input.amount.toFixed(2);
        try {
            return await this.prisma.$transaction(async (tx) => {
                const line = await this.resolveLine(tx, input.orderId, input.orderLineId);
                if (!line) return { ok: false, reason: 'LINE_NOT_FOUND' } as const;

                const lineRows = await tx.$executeRaw`
                    UPDATE "OrderLine"
                    SET "refundedAmount" = "refundedAmount" + ${amount}::numeric
                    WHERE "id" = ${line.id}::uuid
                      AND "refundedAmount" + ${amount}::numeric <= "lineTotal"`;
                if (lineRows === 0) throw new RefundBalanceExceeded('LINE_BALANCE');

                const orderRows = await tx.$executeRaw`
                    UPDATE "Order"
                    SET "refundedAmount" = "refundedAmount" + ${amount}::numeric, "updatedAt" = now()
                    WHERE "id" = ${input.orderId}::uuid
                      AND "refundedAmount" + ${amount}::numeric <= "amount"`;
                if (orderRows === 0) throw new RefundBalanceExceeded('ORDER_BALANCE');

                const [after, lineAfter] = await Promise.all([
                    tx.order.findUniqueOrThrow({ where: { id: input.orderId }, select: { amount: true, refundedAmount: true } }),
                    tx.orderLine.findUniqueOrThrow({ where: { id: line.id }, select: { lineTotal: true, refundedAmount: true } }),
                ]);
                return {
                    ok: true,
                    orderLineId: line.id,
                    lineRefunded: lineAfter.refundedAmount.toFixed(2),
                    lineFullyRefunded: lineAfter.refundedAmount.greaterThanOrEqualTo(lineAfter.lineTotal),
                    orderRefunded: after.refundedAmount.toFixed(2),
                    orderFullyRefunded: after.refundedAmount.greaterThanOrEqualTo(after.amount),
                } as const;
            });
        } catch (error) {
            if (error instanceof RefundBalanceExceeded) return { ok: false, reason: error.reason };
            throw error;
        }
    }

    /**
     * Gives a reserved amount back: the money did not move (the provider refused),
     * or the provider later reported the refund FAILED or CANCELED. Never goes
     * below zero, so a repeated call cannot corrupt the balance.
     */
    async releaseRefund(input: {
        orderId: string;
        orderLineId: string | null;
        amount: Prisma.Decimal;
    }): Promise<void> {
        const amount = input.amount.toFixed(2);
        await this.prisma.$transaction(async (tx) => {
            const line = await this.resolveLine(tx, input.orderId, input.orderLineId);
            if (line) {
                await tx.$executeRaw`
                    UPDATE "OrderLine"
                    SET "refundedAmount" = GREATEST("refundedAmount" - ${amount}::numeric, 0)
                    WHERE "id" = ${line.id}::uuid`;
            }
            await tx.$executeRaw`
                UPDATE "Order"
                SET "refundedAmount" = GREATEST("refundedAmount" - ${amount}::numeric, 0), "updatedAt" = now()
                WHERE "id" = ${input.orderId}::uuid`;
        });
    }

    /**
     * The units of a line, oldest first, with whether each is claimed and whether
     * it has already been let go (its hold released by an earlier refund). What a
     * refund consults to decide which units come back.
     */
    async findLineUnits(input: { orderId: string; orderLineId: string | null }): Promise<{
        orderLineId: string;
        quantity: number;
        lineTotal: Prisma.Decimal;
        refundedAmount: Prisma.Decimal;
        units: { unitId: string; skuId: string; claimId: string | null; released: boolean }[];
    } | null> {
        const resolved = await this.resolveLine(this.prisma as unknown as Prisma.TransactionClient, input.orderId, input.orderLineId);
        if (!resolved) return null;
        const line = await this.prisma.orderLine.findUniqueOrThrow({
            where: { id: resolved.id },
            select: {
                id: true, quantity: true, lineTotal: true, refundedAmount: true,
                units: {
                    orderBy: { createdAt: 'asc' },
                    select: { id: true, skuId: true, claimId: true, reservationId: true },
                },
            },
        });
        const reservationIds = line.units.map((u) => u.reservationId).filter((id): id is string => id !== null);
        const reservations = reservationIds.length > 0
            ? await this.prisma.inventoryReservation.findMany({
                where: { id: { in: reservationIds } },
                select: { id: true, status: true },
            })
            : [];
        const released = new Set(reservations.filter((r) => r.status === 'RELEASED').map((r) => r.id));
        return {
            orderLineId: line.id,
            quantity: line.quantity,
            lineTotal: line.lineTotal,
            refundedAmount: line.refundedAmount,
            units: line.units.map((u) => ({
                unitId: u.id,
                skuId: u.skuId,
                claimId: u.claimId,
                released: u.reservationId !== null && released.has(u.reservationId),
            })),
        };
    }

    /**
     * A refund has been paid. The balances were already moved by `reserveRefund`;
     * this settles what that means for the order itself.
     *
     * - **Status.** The order becomes REFUNDED only once everything it was charged
     *   has been refunded (`refundedAmount >= amount`). A refund of one line, or of
     *   part of a line, leaves the order PAID / PROCESSING / SHIPPED / DELIVERED,
     *   and the buyer sees the refunded amount.
     * - **Stock.** `releaseSkuIds` names the units that are coming back. They are
     *   released (the order lets go of them and they can be sold again) when they
     *   never shipped, or when the caller says they were returned (`unitReturned`).
     *   Not released: a shipped unit with no confirmed return. Whether a released
     *   unit is *sellable* is still the unit's own state: a return with a damaged,
     *   missing or tampered tag is quarantined by claims before this runs.
     *
     * With neither `orderLineId` nor `releaseSkuIds` it refunds the WHOLE order, as
     * a lost dispute does: every line's balance is set to its total and every unit
     * follows the same release rule.
     */
    async markRefunded(input: {
        orderId: string;
        orderLineId?: string | null;
        refundedAt: Date;
        refundRequestId?: string;
        actorId?: string | null;
        unitReturned?: boolean;
        releaseSkuIds?: string[];
    }): Promise<boolean> {
        const wholeOrder = !input.orderLineId && input.releaseSkuIds === undefined;
        return this.prisma.$transaction(async (tx) => {
            const order = await tx.order.findFirst({
                where: { id: input.orderId, status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] } },
                select: { status: true, shippedAt: true, skuId: true, amount: true, refundedAmount: true },
            });
            if (!order) return false;

            const neverShipped =
                (order.status === 'PAID' || order.status === 'PROCESSING') && order.shippedAt === null;
            const mayRestock = neverShipped || input.unitReturned === true;

            if (wholeOrder) {
                // Everything was charged back: every line is refunded in full.
                await tx.$executeRaw`UPDATE "OrderLine" SET "refundedAmount" = "lineTotal" WHERE "orderId" = ${input.orderId}::uuid`;
                await tx.$executeRaw`UPDATE "Order" SET "refundedAmount" = "amount" WHERE "id" = ${input.orderId}::uuid`;
            }
            const fullyRefunded = wholeOrder || order.refundedAmount.greaterThanOrEqualTo(order.amount);

            let released: string[] = [];
            if (mayRestock) {
                if (wholeOrder) {
                    const holds = await tx.inventoryReservation.findMany({
                        where: { orderId: input.orderId, status: { in: ['HELD', 'COMMITTED'] } },
                        select: { skuId: true },
                    });
                    released = holds.map((h) => h.skuId);
                    await tx.inventoryReservation.updateMany({
                        where: { orderId: input.orderId, status: { in: ['HELD', 'COMMITTED'] } },
                        data: { status: 'RELEASED' },
                    });
                } else if ((input.releaseSkuIds ?? []).length > 0) {
                    released = input.releaseSkuIds!;
                    await tx.inventoryReservation.updateMany({
                        where: { orderId: input.orderId, skuId: { in: released }, status: { in: ['HELD', 'COMMITTED'] } },
                        data: { status: 'RELEASED' },
                    });
                }
            }

            // A single-unit order records its unit on the order itself, and checkout and
            // packing treat any order pointing at a unit as a sale: let go of it.
            const clearsSku = order.skuId !== null && released.includes(order.skuId);
            const metadata: Record<string, string> = {
                ...(input.refundRequestId ? { refundRequestId: input.refundRequestId } : {}),
                ...(released.length === 1 ? { releasedSkuId: released[0]! } : {}),
                ...(released.length > 1 ? { releasedSkuIds: released.join(',') } : {}),
            };

            if (fullyRefunded) {
                const updated = await tx.order.updateMany({
                    where: { id: input.orderId, status: order.status },
                    data: {
                        status: 'REFUNDED',
                        updatedAt: input.refundedAt,
                        ...(clearsSku ? { skuId: null } : {}),
                    },
                });
                if (updated.count === 0) return false;
                await recordStatusChange(tx, {
                    orderId: input.orderId, from: order.status, to: 'REFUNDED', source: 'REFUND',
                    actorId: input.actorId ?? null, at: input.refundedAt,
                    ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
                });
            } else if (clearsSku) {
                await tx.order.updateMany({
                    where: { id: input.orderId },
                    data: { skuId: null, updatedAt: input.refundedAt },
                });
            }
            return true;
        });
    }

    /**
     * Links the claim that took ownership of this order's unit.
     *
     * Called from the claims event, and it is what makes "paid on day 1,
     * claimed on day 6" visible on the order itself. Guarded on `claimId:
     * null` so a re-delivered event does not overwrite the first claim with a
     * later one.
     */
    async linkClaim(input: {
        skuId: string;
        claimId: string;
        claimedAt: Date;
    }): Promise<string | null> {
        // The unit the tag belongs to. Its claim is recorded on the unit; the order
        // keeps the FIRST claim on it (`Order.claimId`), as it always did for one item.
        const unit = await this.pickLiveUnit(
            await this.prisma.orderLineUnit.findMany({
                where: { skuId: input.skuId, claimId: null },
                orderBy: { createdAt: 'desc' },
                take: 5,
                select: { id: true, reservationId: true, orderLine: { select: { orderId: true } } },
            }),
        );
        if (unit) {
            const marked = await this.prisma.orderLineUnit.updateMany({
                where: { id: unit.id, claimId: null },
                data: { claimId: input.claimId, claimedAt: input.claimedAt },
            });
            if (marked.count === 0) return null;
            const orderId = unit.orderLine.orderId;
            await this.prisma.order.updateMany({
                where: { id: orderId, claimId: null },
                data: { claimId: input.claimId, claimedAt: input.claimedAt },
            });
            return orderId;
        }

        // An order with no unit rows (it predates them): the single-item columns apply.
        const order = await this.prisma.order.findFirst({
            where: { skuId: input.skuId, claimId: null },
            select: { id: true },
            orderBy: { placedAt: 'desc' },
        });
        if (!order) return null;

        const updated = await this.prisma.order.updateMany({
            where: { id: order.id, claimId: null },
            data: { claimId: input.claimId, claimedAt: input.claimedAt },
        });
        return updated.count > 0 ? order.id : null;
    }

    /**
     * The buyer tapped the unit's tag: they have the item, so a SHIPPED order
     * is DELIVERED — the strongest proof of delivery there is, and the only
     * automatic one without a carrier feed. Guarded on SHIPPED: an order
     * already delivered (or never shipped) is left alone.
     */
    async deliverOnClaim(input: {
        orderId: string;
        claimId: string;
        claimerId: string;
        claimedAt: Date;
    }): Promise<boolean> {
        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.order.updateMany({
                where: { id: input.orderId, status: 'SHIPPED' },
                data: { status: 'DELIVERED', deliveredAt: input.claimedAt, updatedAt: input.claimedAt },
            });
            if (updated.count === 0) return false;
            await tx.orderShipment.updateMany({
                where: { orderId: input.orderId, status: 'ACTIVE', deliveredAt: null },
                data: { deliveredAt: input.claimedAt, deliveredVia: 'NFC_CLAIM', updatedAt: input.claimedAt },
            });
            await recordStatusChange(tx, {
                orderId: input.orderId, from: 'SHIPPED', to: 'DELIVERED', source: 'NFC_CLAIM',
                actorId: input.claimerId, reason: 'Buyer tapped the NFC tag',
                metadata: { claimId: input.claimId }, at: input.claimedAt,
            });
            return true;
        });
    }

    /**
     * Cancels an order nobody paid for, and frees its unit.
     *
     * The one way an unpaid order is cancelled — by an operator, or by the
     * unpaid-order sweep. Guarded on PENDING_PAYMENT, so a payment that
     * settles at the same moment wins and this returns false.
     */
    async cancelUnpaid(input: {
        orderId: string;
        now: Date;
        source: 'ADMIN' | 'CHECKOUT_SWEEP' | 'BUYER';
        actorId?: string | null;
        reason?: string | null;
    }): Promise<boolean> {
        return this.prisma.$transaction(async (tx) => {
            const updated = await tx.order.updateMany({
                where: { id: input.orderId, status: 'PENDING_PAYMENT' },
                data: { status: 'CANCELLED', updatedAt: input.now },
            });
            if (updated.count === 0) return false;
            await recordStatusChange(tx, {
                orderId: input.orderId, from: 'PENDING_PAYMENT', to: 'CANCELLED', source: input.source,
                actorId: input.actorId ?? null, reason: input.reason ?? null, at: input.now,
            });
            await tx.inventoryReservation.updateMany({
                where: { orderId: input.orderId, status: 'HELD' },
                data: { status: 'RELEASED' },
            });
            await this.deps.discounts?.release(tx, input.orderId, input.source, input.now);
            return true;
        });
    }

    /**
     * Unpaid orders whose hold ran out before `cutoff` (now − grace) — the
     * ones the sweep cancels. An order with a COMMITTED hold is never one of
     * them: its payment went through.
     */
    async findExpiredUnpaid(cutoff: Date, limit: number): Promise<string[]> {
        const rows = await this.prisma.order.findMany({
            where: {
                status: 'PENDING_PAYMENT',
                placedAt: { lt: cutoff },
                inventoryReservations: {
                    none: { OR: [{ status: 'COMMITTED' }, { expiresAt: { gt: cutoff } }] },
                },
            },
            select: { id: true },
            orderBy: { placedAt: 'asc' },
            take: limit,
        });
        return rows.map((row) => row.id);
    }

    /** The unexpired hold of an order, if it has one — for resuming a checkout. */
    async findLiveHold(orderId: string): Promise<{
        reservationId: string;
        skuId: string;
        expiresAt: Date;
        /** Every unit the order holds (one per reservation). `reservationId`/`skuId` above are the first. */
        units: { reservationId: string; skuId: string; orderLineId: string | null }[];
    } | null> {
        const holds = await this.prisma.inventoryReservation.findMany({
            where: { orderId, status: 'HELD', expiresAt: { gt: new Date() } },
            orderBy: { createdAt: 'asc' },
            select: { id: true, skuId: true, orderLineId: true, expiresAt: true },
        });
        const first = holds[0];
        if (!first) return null;
        return {
            reservationId: first.id,
            skuId: first.skuId,
            expiresAt: first.expiresAt,
            units: holds.map((h) => ({ reservationId: h.id, skuId: h.skuId, orderLineId: h.orderLineId })),
        };
    }

    /**
     * The buyer's unpaid order for this exact basket that still holds its units.
     * A client `Idempotency-Key` is checked first and answers whatever the order's
     * state, so a replay always returns the same order. Otherwise the basket's
     * fingerprint (same lines, same market) finds the open one.
     */
    async findOpenCheckout(input: {
        buyerId: string;
        lines: BasketLine[];
        marketId: string | null;
        clientRequestKey?: string | null;
        couponCode?: string | null;
    }): Promise<string | null> {
        const key = basketKey(input.lines, input.marketId, input.couponCode ?? null);
        if (input.clientRequestKey) {
            const byKey = await this.prisma.order.findFirst({
                where: { buyerId: input.buyerId, clientRequestKey: input.clientRequestKey },
                select: { id: true, checkoutKey: true },
            });
            if (byKey) {
                if (byKey.checkoutKey && byKey.checkoutKey !== key) {
                    throw AppError.conflict(
                        'This checkout key was already used for different items.',
                        BASKET_ERROR_CODES.CHECKOUT_KEY_REUSED,
                    );
                }
                return byKey.id;
            }
        }
        const order = await this.prisma.order.findFirst({
            where: {
                buyerId: input.buyerId,
                checkoutKey: key,
                status: 'PENDING_PAYMENT',
                inventoryReservations: { some: { status: 'HELD', expiresAt: { gt: new Date() } } },
            },
            orderBy: { placedAt: 'desc' },
            select: { id: true },
        });
        return order?.id ?? null;
    }

    /** The sweeper: every hold past its expiry goes back on sale. */
    async releaseExpiredReservations(now: Date): Promise<number> {
        const result = await this.prisma.inventoryReservation.updateMany({
            where: { status: 'HELD', expiresAt: { lte: now } },
            data: { status: 'RELEASED' },
        });
        return result.count;
    }

    /** The money facts a refund, a dispute or an accrual needs. */
    findSummary(orderId: string) {
        return this.prisma.order.findUnique({
            where: { id: orderId },
            select: {
                id: true,
                buyerId: true,
                status: true,
                organizationId: true,
                marketId: true,
                skuId: true,
                claimId: true,
                productId: true,
                variantId: true,
                quantity: true,
                amount: true,
                refundedAmount: true,
                currency: true,
                gateway: true,
                deliveredAt: true,
                drop: { select: { collectionId: true, artistId: true } },
                _count: { select: { lines: true } },
                lines: {
                    orderBy: { position: 'asc' },
                    select: { id: true, position: true, quantity: true, lineTotal: true, refundedAmount: true },
                },
            },
        });
    }

    /**
     * The settled order behind a serialized unit, with its cost of goods.
     *
     * Reaches `drop.dropPrices` — two hops into another module's
     * partial. The same documented shortcut collections takes through
     * `sku.drop`, and for the same reason: COGS lives on the price row, the
     * accrual needs it, and a port for one decimal would be ceremony. On
     * extraction this hop becomes a call to the catalog service.
     */
    /**
     * The sold unit behind a serialized unit: its line (price, drop, cost) and its order.
     * Royalty is earned per unit, on what that unit sold for, never on the whole
     * order: an order can hold several drops, even several artists' work.
     */
    async findAccruableUnitForSku(skuId: string) {
        const rows = await this.prisma.orderLineUnit.findMany({
            where: {
                skuId,
                orderLine: { order: { status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] } } },
            },
            orderBy: { createdAt: 'desc' },
            take: 5,
            select: {
                skuId: true,
                reservationId: true,
                orderLine: {
                    select: {
                        productId: true,
                        variantId: true,
                        unitPrice: true,
                        // The price actually paid per unit is worked out from these when a discount applied.
                        subtotal: true,
                        quantity: true,
                        snapshot: true,
                        order: {
                            select: {
                                id: true, buyerId: true, status: true, organizationId: true,
                                marketId: true, currency: true,
                            },
                        },
                        drop: {
                            select: {
                                collectionId: true,
                                artistId: true,
                                dropPrices: {
                                    where: { status: 'ACTIVE' },
                                    select: { marketId: true, variantId: true, costOfGoods: true },
                                },
                            },
                        },
                    },
                },
            },
        });
        return this.pickLiveUnit(rows);
    }

    /**
     * A unit row whose hold has not been released. A unit that went back into stock
     * after a refund keeps its old row, and when it is sold again the sku has two:
     * the live one is the sale that counts.
     */
    private async pickLiveUnit<T extends { reservationId: string | null }>(rows: T[]): Promise<T | null> {
        const ids = rows.map((r) => r.reservationId).filter((id): id is string => id !== null);
        const released = new Set(
            ids.length === 0
                ? []
                : (await this.prisma.inventoryReservation.findMany({
                    where: { id: { in: ids }, status: 'RELEASED' },
                    select: { id: true },
                })).map((r) => r.id),
        );
        return rows.find((r) => r.reservationId === null || !released.has(r.reservationId)) ?? null;
    }

    /**
     * Every unit a settled order sold, for royalty accrual at the sale.
     *
     * Units whose hold has been released are left out: a unit that has already
     * come back on a refund earned nothing, and must not be accrued by the
     * quarterly catch-up after the event.
     */
    async findAccruableUnitsForOrder(orderId: string) {
        const rows = await this.prisma.orderLineUnit.findMany({
            where: {
                orderLine: {
                    orderId,
                    order: { status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] } },
                },
            },
            orderBy: { createdAt: 'asc' },
            select: {
                id: true,
                skuId: true,
                reservationId: true,
                orderLine: {
                    select: {
                        productId: true,
                        variantId: true,
                        unitPrice: true,
                        subtotal: true,
                        quantity: true,
                        snapshot: true,
                        order: {
                            select: {
                                id: true, buyerId: true, status: true, organizationId: true,
                                marketId: true, currency: true, paidAt: true, placedAt: true,
                            },
                        },
                        drop: {
                            select: {
                                collectionId: true,
                                artistId: true,
                                dropPrices: {
                                    where: { status: 'ACTIVE' },
                                    select: { marketId: true, variantId: true, costOfGoods: true },
                                },
                            },
                        },
                    },
                },
            },
        });
        const ids = rows.map((r) => r.reservationId).filter((id): id is string => id !== null);
        const released = new Set(
            ids.length === 0
                ? []
                : (await this.prisma.inventoryReservation.findMany({
                    where: { id: { in: ids }, status: 'RELEASED' },
                    select: { id: true },
                })).map((r) => r.id),
        );
        return {
            /** False for an order from before unit rows existed: the single-item fields apply. */
            hasUnits: rows.length > 0,
            units: rows.filter((r) => r.reservationId === null || !released.has(r.reservationId)),
        };
    }

    /** When a settled order was paid, and its single-item unit, for orders that have no unit rows. */
    findLegacySale(orderId: string) {
        return this.prisma.order.findFirst({
            where: { id: orderId, status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] } },
            select: { id: true, skuId: true, paidAt: true, placedAt: true },
        });
    }

    /**
     * Settled orders paid in [from, to), oldest first, a page at a time — the
     * quarterly payout run's catch-up accrual walks these.
     */
    async listSettledOrderIds(input: { from: Date | null; to: Date; afterId?: string | null; take: number }) {
        const rows = await this.prisma.order.findMany({
            where: {
                status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] },
                paidAt: { ...(input.from ? { gte: input.from } : {}), lt: input.to },
                ...(input.afterId ? { id: { gt: input.afterId } } : {}),
            },
            orderBy: { id: 'asc' },
            take: input.take,
            select: { id: true },
        });
        return rows.map((r) => r.id);
    }

    /** The order that sold a unit, for orders that have no unit rows. */
    findAccruableOrderForSku(skuId: string) {
        return this.prisma.order.findFirst({
            where: {
                skuId,
                status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] },
            },
            select: {
                id: true,
                buyerId: true,
                status: true,
                organizationId: true,
                productId: true,
                variantId: true,
                marketId: true,
                quantity: true,
                amount: true,
                currency: true,
                lines: {
                    orderBy: { position: 'asc' },
                    select: {
                        productId: true,
                        variantId: true,
                        quantity: true,
                        drop: {
                            select: {
                                dropPrices: {
                                    where: { status: 'ACTIVE' },
                                    select: { marketId: true, variantId: true, costOfGoods: true },
                                },
                            },
                        },
                    },
                },
                drop: {
                    select: {
                        collectionId: true,
                        artistId: true,
                        dropPrices: {
                            where: { status: 'ACTIVE' },
                            select: {
                                marketId: true,
                                variantId: true,
                                costOfGoods: true,
                            },
                        },
                    },
                },
            },
            orderBy: { placedAt: 'desc' },
        });
    }

    findOrderRevenue(orderId: string) {
        return this.prisma.order.findUnique({
            where: { id: orderId },
            select: {
                id: true,
                buyerId: true,
                status: true,
                organizationId: true,
                productId: true,
                variantId: true,
                marketId: true,
                quantity: true,
                amount: true,
                currency: true,
                lines: {
                    orderBy: { position: 'asc' },
                    select: {
                        productId: true,
                        variantId: true,
                        quantity: true,
                        drop: {
                            select: {
                                dropPrices: {
                                    where: { status: 'ACTIVE' },
                                    select: { marketId: true, variantId: true, costOfGoods: true },
                                },
                            },
                        },
                    },
                },
                drop: {
                    select: {
                        collectionId: true,
                        artistId: true,
                        dropPrices: {
                            where: { status: 'ACTIVE' },
                            select: {
                                marketId: true,
                                variantId: true,
                                costOfGoods: true,
                            },
                        },
                    },
                },
            },
        });
    }

    /**
     * Everything the tax module needs to raise the invoice for one order.
     *
     * A separate query from `findOrderRevenue` on purpose: an invoice needs the
     * buyer's name, e-mail and **billing** address, which a royalty accrual has
     * no business loading. Keeping them apart means the accrual path never
     * pulls a customer's postal address into memory.
     */
    findInvoiceableOrder(orderId: string) {
        return this.prisma.order.findUnique({
            where: { id: orderId },
            select: {
                id: true,
                buyerId: true,
                status: true,
                organizationId: true,
                productId: true,
                skuId: true,
                quantity: true,
                unitPrice: true,
                amount: true,
                currency: true,
                placedAt: true,
                drop: { select: { name: true } },
                lines: {
                    orderBy: { position: 'asc' },
                    select: {
                        productId: true,
                        quantity: true,
                        unitPrice: true,
                        taxRate: true,
                        hsnCode: true,
                        shippingAmount: true,
                        subtotal: true,
                        snapshot: true,
                        drop: { select: { name: true } },
                        units: { select: { skuId: true } },
                    },
                },
                buyer: { select: { fullName: true, email: true } },
                orderAddresss: {
                    // Billing, and only billing: the invoice states where the
                    // customer is taxed, which is not necessarily where the
                    // parcel went.
                    where: { usage: 'BILLING' },
                    select: {
                        recipientName: true,
                        line1: true,
                        line2: true,
                        city: true,
                        state: true,
                        postalCode: true,
                        countryCode: true,
                    },
                },
            },
        });
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    /**
     * Copies the buyer's chosen addresses onto the order.
     *
     * A copy, not a reference: an order must always show where it was actually
     * sent, even after the buyer edits or deletes the address book entry. The
     * address is silently skipped if it is not the buyer's own — an id from
     * another user's book is not an error worth failing a checkout over, it is
     * a request that gets nothing.
     */
    private async snapshotAddresses(
        tx: Prisma.TransactionClient,
        input: {
            orderId: string;
            buyerId: string;
            shippingAddressId: string | null;
            billingAddressId: string | null;
            now: Date;
        },
    ): Promise<void> {
        const wanted: { id: string; usage: 'SHIPPING' | 'BILLING' }[] = [];
        if (input.shippingAddressId) {
            wanted.push({ id: input.shippingAddressId, usage: 'SHIPPING' });
        }
        if (input.billingAddressId) {
            wanted.push({ id: input.billingAddressId, usage: 'BILLING' });
        }
        if (wanted.length === 0) return;

        for (const entry of wanted) {
            const address = await tx.address.findFirst({
                // Same rule the users module applies before checkout (ignore an
                // id that is not the buyer's, never copy an archived one); kept
                // here too so a race with an archive cannot snapshot a dead entry.
                where: { id: entry.id, userId: input.buyerId, isActive: true, archivedAt: null },
            });
            if (!address) continue;

            await tx.orderAddress.create({
                data: {
                    id: randomUUID(),
                    orderId: input.orderId,
                    usage: entry.usage,
                    sourceAddressId: address.id,
                    label: address.label,
                    labelCustom: address.labelCustom,
                    recipientName: address.recipientName,
                    line1: address.line1,
                    line2: address.line2,
                    city: address.city,
                    state: address.state,
                    postalCode: address.postalCode,
                    countryCode: address.countryCode,
                    phone: address.phone,
                    createdAt: input.now,
                },
            });
        }
    }
}

/** Thrown inside reserveRefund's transaction to roll back when a balance would be exceeded. */
class RefundBalanceExceeded extends Error {
    constructor(readonly reason: 'LINE_BALANCE' | 'ORDER_BALANCE') {
        super(reason);
    }
}

/** Thrown inside markPaid's transaction to roll back a commit that lost its order. */
class SettlementLost extends Error {}
