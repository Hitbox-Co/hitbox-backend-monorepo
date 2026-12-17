import { z } from 'zod';
import { ORDER_LINE_MAX_QUANTITY } from '../constants/orders.constant';
import type { CartDropCard } from '../domain/interfaces/cart-catalog.interface';

const uuid = z.string().uuid();

/** Units of one drop in the cart: each is its own serialized piece. */
const quantity = z.coerce.number().int().min(1).max(ORDER_LINE_MAX_QUANTITY);

export const addCartItemSchema = z
    .object({
        productId: uuid,
        variantId: uuid.optional(),
        /** How many to add (default 1). Adding something already in the cart changes nothing: use PATCH /cart/:itemId. */
        quantity: quantity.optional(),
        /**
         * Box (group drop) only: the variant picked for each part that has
         * variants. The same box with different picks is a separate row.
         */
        parts: z.array(z.object({ productId: uuid, variantId: uuid }).strict()).max(10).optional(),
    })
    .strict();

export const updateCartItemSchema = z.object({ quantity }).strict();
export type UpdateCartItemDto = z.infer<typeof updateCartItemSchema>;

export const cartItemIdParamSchema = z.object({ itemId: uuid });

/** `?marketId=` on GET/POST /cart. Never an error: a bad, unknown or inactive id is ignored. */
export const cartMarketQuerySchema = z.object({ marketId: uuid.optional().catch(undefined) });

export type AddCartItemDto = z.infer<typeof addCartItemSchema>;

/** One cart row as the app receives it. */
export interface CartItemView {
    id: string;
    productId: string;
    variant: { id: string; label: string } | null;
    /** Box only (else null): the variant picked for each part, with its label. */
    parts: { productId: string; name: string; variantId: string; label: string }[] | null;
    /** Units wanted (boxes, for a box). */
    quantity: number;
    addedAt: string;
    /** Null only if the drop row itself is gone (drops are soft-deleted, so in practice never). */
    product: CartDropCard | null;
}

export interface CartView {
    items: CartItemView[];
    /**
     * The whole cart as a `POST /checkout` body: every purchasable row as an
     * `items` line. Send it as is to pay for the cart in ONE order.
     */
    checkoutItems: {
        productId: string;
        variantId: string | null;
        quantity: number;
        /** Box only: the part picks, ready for `items[].parts`. */
        parts?: { productId: string; variantId: string }[];
    }[];
    summary: {
        itemCount: number;
        /** Rows that `POST /checkout` would accept right now. */
        purchasableCount: number;
        /**
         * Sum of the purchasable rows' base prices × quantity, one entry per
         * currency (decimal strings, 2 places). Indicative only: checkout prices
         * each line at the buyer's market and variant, and `POST /checkout/quote`
         * gives the exact total with tax.
         */
        subtotals: { currency: string; amount: string }[];
    };
}
