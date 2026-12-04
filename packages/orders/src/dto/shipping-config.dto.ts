import { z } from 'zod';

const uuid = z.string().uuid();

/** Money in, as a string with at most two decimals. */
const money = z
    .string()
    .regex(/^\d{1,10}(\.\d{1,2})?$/, 'Must be an amount with at most 2 decimal places.');

export const idParamSchema = z.object({ id: uuid });

/** DELETE /shipping/rates/:id: `?permanent=true` removes an unused rate for good. */
export const deleteRateQuerySchema = z.object({
    permanent: z
        .union([z.literal('true'), z.literal('false')])
        .transform((v) => v === 'true')
        .default('false'),
});

// ── Warehouses ──────────────────────────────────────────────────────────────

export const createWarehouseSchema = z
    .object({
        name: z.string().trim().min(1).max(120),
        /** Short stable code, e.g. "BLR-01". Stored upper-case. */
        code: z.string().trim().min(2).max(24).regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, 'Letters, digits, - and _ only.'),
        /** ISO 3166-1 alpha-2, e.g. "IN". */
        countryCode: z.string().trim().length(2).regex(/^[A-Za-z]{2}$/),
        /** Omit for a platform warehouse available to every organization. */
        organizationId: uuid.optional(),
        isDefault: z.boolean().default(false),
    })
    .strict();
export type CreateWarehouseDto = z.infer<typeof createWarehouseSchema>;

export const updateWarehouseSchema = z
    .object({
        name: z.string().trim().min(1).max(120),
        countryCode: z.string().trim().length(2).regex(/^[A-Za-z]{2}$/),
        isDefault: z.boolean(),
        isActive: z.boolean(),
    })
    .partial()
    .strict()
    .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one field to change.' })
    .refine((v) => !(v.isDefault === true && v.isActive === false), {
        message: 'A warehouse cannot be both the default and inactive.',
        path: ['isDefault'],
    });
export type UpdateWarehouseDto = z.infer<typeof updateWarehouseSchema>;

export const listWarehousesQuerySchema = z.object({
    organizationId: uuid.optional(),
    /** Only warehouses that can serve this market: those in one of its countries. */
    marketId: uuid.optional(),
    includeInactive: z
        .union([z.literal('true'), z.literal('false')])
        .transform((v) => v === 'true')
        .default('false'),
});
export type ListWarehousesQuery = z.infer<typeof listWarehousesQuerySchema>;

export interface WarehouseView {
    id: string;
    name: string;
    code: string;
    countryCode: string;
    organizationId: string | null;
    isDefault: boolean;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
}

// ── Shipping rates ──────────────────────────────────────────────────────────

/**
 * A rate aims at ONE of: a drop (`productId`), a category (`category`), or
 * neither (the market's general rate). Never both a drop and a category.
 */
const rateTarget = (v: { productId?: unknown; category?: unknown }) =>
    !(v.productId !== undefined && v.category !== undefined);
const RATE_TARGET_MESSAGE = 'Aim a rate at a drop (productId) or a category, not both. Send neither for the market-wide rate.';

export const createShippingRateSchema = z
    .object({
        marketId: uuid,
        /** Omit to apply whichever warehouse the line ships from. */
        warehouseId: uuid.optional(),
        providerName: z.string().trim().min(1).max(80),
        productId: uuid.optional(),
        category: z.string().trim().min(1).max(60).optional(),
        /** In the market's currency, tax included. `"0.00"` makes shipping free for this target. */
        amount: money,
        /** True: `amount` is charged per unit. False: once per order line. */
        perUnit: z.boolean().default(false),
        /** Breaks ties between equally specific rates. Higher wins. */
        priority: z.number().int().min(-1000).max(1000).default(0),
    })
    .strict()
    .refine(rateTarget, { message: RATE_TARGET_MESSAGE, path: ['category'] });
export type CreateShippingRateDto = z.infer<typeof createShippingRateSchema>;

export const updateShippingRateSchema = z
    .object({
        providerName: z.string().trim().min(1).max(80),
        amount: money,
        perUnit: z.boolean(),
        priority: z.number().int().min(-1000).max(1000),
        isActive: z.boolean(),
    })
    .partial()
    .strict()
    .refine((v) => Object.keys(v).length > 0, { message: 'Send at least one field to change.' });
export type UpdateShippingRateDto = z.infer<typeof updateShippingRateSchema>;

export const listShippingRatesQuerySchema = z.object({
    marketId: uuid.optional(),
    warehouseId: uuid.optional(),
    productId: uuid.optional(),
    includeInactive: z
        .union([z.literal('true'), z.literal('false')])
        .transform((v) => v === 'true')
        .default('false'),
});
export type ListShippingRatesQuery = z.infer<typeof listShippingRatesQuerySchema>;

export interface ShippingRateView {
    id: string;
    marketId: string;
    warehouseId: string | null;
    providerName: string;
    productId: string | null;
    category: string | null;
    amount: string;
    perUnit: boolean;
    priority: number;
    isActive: boolean;
    createdAt: string;
    updatedAt: string;
}
