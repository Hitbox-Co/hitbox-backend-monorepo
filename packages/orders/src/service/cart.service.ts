import { Prisma } from '@hitbox/database';
import type { CartItem } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import type { Logger } from 'pino';
import { CART_MAX_ITEMS, ORDERS_ERROR_CODES } from '../constants/orders.constant';
import type { CartDropCard, ICartCatalog } from '../domain/interfaces/cart-catalog.interface';
import type { AddCartItemDto, CartItemView, CartView } from '../dto/cart.dto';
import type { CartRepository } from '../repository/cart.repository';
import { partsKeyOf } from '../domain/checkout-key';

interface CartServiceDeps {
    cart: CartRepository;
    catalog: ICartCatalog;
    logger: Logger;
}

/**
 * The mobile cart: a list of drops the buyer means to buy.
 *
 * It reserves nothing and stores no price. An order is exactly one
 * serialized unit, so the app checks each row out with `POST /checkout`;
 * `markPaid` deletes the matching row in the same transaction.
 */
export class CartService {
    constructor(private readonly deps: CartServiceDeps) { }

    /** GET /cart — every row with live price and availability, plus a summary. */
    async get(userId: string, marketId?: string | null): Promise<CartView> {
        const rows = await this.deps.cart.list(userId);
        const cards = new Map(
            (await this.deps.catalog.findCards(rows.map((row) => row.productId), marketId)).map((card) => [card.id, card]),
        );
        const items = rows.map((row) => this.toView(row, cards.get(row.productId) ?? null));
        return {
            items,
            checkoutItems: items
                .filter((item) => item.product?.isPurchasable)
                .map((item) => ({
                    productId: item.productId,
                    variantId: item.variant?.id ?? null,
                    quantity: item.quantity,
                    ...(item.parts && item.parts.length > 0
                        ? { parts: item.parts.map((p) => ({ productId: p.productId, variantId: p.variantId })) }
                        : {}),
                })),
            summary: summarise(items),
        };
    }

    /**
     * PATCH /cart/:itemId — change how many units of a row. The row must be the
     * caller's; the drop is re-checked so a quantity can't be set on something
     * checkout would no longer accept.
     */
    async setQuantity(
        userId: string,
        itemId: string,
        quantity: number,
        marketId?: string | null,
    ): Promise<CartItemView> {
        const row = await this.deps.cart.setQuantity(userId, itemId, quantity);
        if (!row) {
            throw AppError.notFound('Cart item not found.', ORDERS_ERROR_CODES.CART_ITEM_NOT_FOUND);
        }
        const [card] = await this.deps.catalog.findCards([row.productId], marketId);
        return this.toView(row, card ?? null);
    }

    /**
     * POST /cart — idempotent. Adding a drop (and variant) already in the cart
     * returns the existing row with `created: false`.
     *
     * Only something checkout would accept right now can be added; anything
     * else (not on sale, closed, unpriced) is the same 400
     * `ORDERS_NOT_PURCHASABLE` / `ORDERS_NO_PRICE` checkout would give.
     */
    async add(
        userId: string,
        dto: AddCartItemDto,
        marketId?: string | null,
    ): Promise<{ item: CartItemView; created: boolean }> {
        const variantId = dto.variantId ?? null;
        const card = await this.requirePurchasable(dto.productId, variantId, marketId);
        const parts = await this.checkBoxParts(dto.productId, variantId, dto.parts ?? []);
        const partsKey = partsKeyOf(parts);

        const existing = await this.deps.cart.findOne(userId, dto.productId, variantId, partsKey);
        if (existing) return { item: this.toView(existing, card), created: false };

        if ((await this.deps.cart.count(userId)) >= CART_MAX_ITEMS) {
            throw AppError.conflict(
                `Your cart can hold at most ${CART_MAX_ITEMS} items.`,
                ORDERS_ERROR_CODES.CART_FULL,
                { max: CART_MAX_ITEMS },
            );
        }

        try {
            const row = await this.deps.cart.create({
                userId,
                productId: dto.productId,
                variantId,
                quantity: dto.quantity ?? 1,
                parts,
                partsKey,
            });
            return { item: this.toView(row, card), created: true };
        } catch (error) {
            // A double tap: the unique indexes let exactly one insert through.
            if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
                const row = await this.deps.cart.findOne(userId, dto.productId, variantId, partsKey);
                if (row) return { item: this.toView(row, card), created: false };
            }
            throw error;
        }
    }

    /** DELETE /cart/:itemId */
    async remove(userId: string, itemId: string): Promise<void> {
        if ((await this.deps.cart.deleteById(userId, itemId)) === 0) {
            throw AppError.notFound('Cart item not found.', ORDERS_ERROR_CODES.CART_ITEM_NOT_FOUND);
        }
    }

    /** DELETE /cart — empties the cart. */
    async clear(userId: string): Promise<{ removed: number }> {
        return { removed: await this.deps.cart.clear(userId) };
    }

    private async requirePurchasable(
        productId: string,
        variantId: string | null,
        marketId?: string | null,
    ): Promise<CartDropCard> {
        const [card] = await this.deps.catalog.findCards([productId], marketId);
        if (!card || !card.isViewable) {
            throw AppError.notFound('Drop not found.', ORDERS_ERROR_CODES.NOT_FOUND);
        }
        if (variantId && !card.variants.some((variant) => variant.id === variantId && variant.isActive)) {
            throw AppError.notFound('That variant does not belong to this drop.', ORDERS_ERROR_CODES.VARIANT_NOT_FOUND);
        }
        if (!card.isPurchasable) {
            const noPrice = card.unavailableReason === 'NO_PRICE' || card.unavailableReason === 'NOT_AVAILABLE_IN_REGION';
            throw AppError.badRequest(
                card.unavailableReason === 'NOT_AVAILABLE_IN_REGION'
                    ? 'This drop is not available in your region.'
                    : 'This drop cannot be bought right now.',
                noPrice ? ORDERS_ERROR_CODES.NO_PRICE : ORDERS_ERROR_CODES.NOT_PURCHASABLE,
                { status: card.status, reason: card.unavailableReason },
            );
        }
        return card;
    }

    /**
     * For a box: every part with variants has exactly one of its own picked, and
     * nothing else is picked. Returns the picks (empty for a drop that is not a
     * box), so checkout later gets the same choice the buyer made here.
     */
    private async checkBoxParts(
        productId: string,
        variantId: string | null,
        picks: { productId: string; variantId: string }[],
    ): Promise<{ productId: string; variantId: string }[]> {
        const parts = await this.deps.cart.findBoxParts(productId);
        if (!parts) {
            if (picks.length > 0) {
                throw AppError.badRequest('`parts` is only for a box.', ORDERS_ERROR_CODES.GROUP_PART_INVALID);
            }
            return [];
        }
        if (variantId) {
            throw AppError.badRequest(
                'A box has no variants of its own. Pick each part\'s variant in `parts`.',
                ORDERS_ERROR_CODES.GROUP_PART_INVALID,
            );
        }
        const chosen: { productId: string; variantId: string }[] = [];
        for (const pick of picks) {
            const part = parts.find((p) => p.id === pick.productId);
            if (!part) {
                throw AppError.badRequest('That drop is not in this box.', ORDERS_ERROR_CODES.GROUP_PART_INVALID, {
                    partId: pick.productId,
                });
            }
            if (!part.variants.some((v) => v.id === pick.variantId)) {
                throw AppError.badRequest(
                    `That variant does not belong to ${part.name}.`,
                    ORDERS_ERROR_CODES.VARIANT_NOT_FOUND,
                    { partId: part.id, variantId: pick.variantId },
                );
            }
            if (!chosen.some((c) => c.productId === pick.productId)) chosen.push(pick);
        }
        const missing = parts.filter((p) => p.variants.length > 0 && !chosen.some((c) => c.productId === p.id));
        if (missing.length > 0) {
            throw AppError.badRequest(
                `Pick a variant for ${missing.map((p) => p.name).join(', ')}.`,
                ORDERS_ERROR_CODES.GROUP_VARIANT_REQUIRED,
                { partIds: missing.map((p) => p.id) },
            );
        }
        return chosen;
    }

    private toView(row: CartItem, card: CartDropCard | null): CartItemView {
        const picks = Array.isArray(row.parts)
            ? (row.parts as { productId: string; variantId: string }[])
            : [];
        return {
            id: row.id,
            productId: row.productId,
            variant: row.variantId
                ? { id: row.variantId, label: card?.variants.find((v) => v.id === row.variantId)?.label ?? '' }
                : null,
            parts: picks.length > 0
                ? picks.map((pick) => {
                    const part = card?.parts?.find((p) => p.dropId === pick.productId);
                    return {
                        productId: pick.productId,
                        name: part?.name ?? '',
                        variantId: pick.variantId,
                        label: part?.variants.find((v) => v.id === pick.variantId)?.label ?? '',
                    };
                })
                : null,
            quantity: row.quantity,
            addedAt: row.createdAt.toISOString(),
            product: card,
        };
    }
}

function summarise(items: CartItemView[]): CartView['summary'] {
    const totals = new Map<string, Prisma.Decimal>();
    let purchasableCount = 0;
    for (const item of items) {
        const card = item.product;
        if (!card?.isPurchasable || !card.price) continue;
        purchasableCount += 1;
        const current = totals.get(card.price.currency) ?? new Prisma.Decimal(0);
        totals.set(card.price.currency, current.plus(new Prisma.Decimal(card.price.amount).times(item.quantity)));
    }
    return {
        itemCount: items.length,
        purchasableCount,
        subtotals: [...totals].map(([currency, amount]) => ({ currency, amount: amount.toFixed(2) })),
    };
}
