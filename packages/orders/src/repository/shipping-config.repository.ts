import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import type { PrismaClient, ShippingRate, Warehouse } from '@hitbox/database';

/** Warehouses and shipping rates: the data behind per-line shipping. */
export class ShippingConfigRepository {
    constructor(private readonly prisma: PrismaClient) { }

    // ── Warehouses ──────────────────────────────────────────────────────────

    async listWarehouses(input: {
        organizationId?: string | undefined;
        marketId?: string | undefined;
        includeInactive: boolean;
    }): Promise<Warehouse[]> {
        const countries = input.marketId ? await this.marketCountryCodes(input.marketId) : null;
        return this.prisma.warehouse.findMany({
            where: {
                archivedAt: null,
                ...(input.includeInactive ? {} : { isActive: true }),
                ...(input.organizationId ? { organizationId: input.organizationId } : {}),
                ...(countries ? { countryCode: { in: countries } } : {}),
            },
            orderBy: [{ isDefault: 'desc' }, { name: 'asc' }],
        });
    }

    findWarehouse(id: string): Promise<Warehouse | null> {
        return this.prisma.warehouse.findFirst({ where: { id, archivedAt: null } });
    }

    /**
     * Creates a warehouse. When it is the default, any other default of the same
     * organization (or of the platform) stops being one, in the same transaction:
     * there is at most one default per organization.
     */
    createWarehouse(input: {
        name: string;
        code: string;
        countryCode: string;
        organizationId: string | null;
        isDefault: boolean;
    }): Promise<Warehouse> {
        const now = new Date();
        return this.prisma.$transaction(async (tx) => {
            if (input.isDefault) {
                await tx.warehouse.updateMany({
                    where: { organizationId: input.organizationId, isDefault: true },
                    data: { isDefault: false, updatedAt: now },
                });
            }
            return tx.warehouse.create({
                data: {
                    id: randomUUID(),
                    name: input.name,
                    code: input.code,
                    countryCode: input.countryCode,
                    organizationId: input.organizationId,
                    isDefault: input.isDefault,
                    isActive: true,
                    createdAt: now,
                    updatedAt: now,
                },
            });
        });
    }

    updateWarehouse(
        id: string,
        organizationId: string | null,
        data: { name?: string; countryCode?: string; isDefault?: boolean; isActive?: boolean },
    ): Promise<Warehouse> {
        const now = new Date();
        return this.prisma.$transaction(async (tx) => {
            if (data.isDefault) {
                await tx.warehouse.updateMany({
                    where: { organizationId, isDefault: true, id: { not: id } },
                    data: { isDefault: false, updatedAt: now },
                });
            }
            return tx.warehouse.update({ where: { id }, data: { ...data, updatedAt: now } });
        });
    }

    /** Soft delete: an old order line may still point at it. */
    async archiveWarehouse(id: string): Promise<void> {
        const now = new Date();
        await this.prisma.warehouse.update({
            where: { id },
            data: { archivedAt: now, isActive: false, isDefault: false, updatedAt: now },
        });
    }

    // ── Shipping rates ──────────────────────────────────────────────────────

    listRates(input: {
        marketId?: string | undefined;
        warehouseId?: string | undefined;
        productId?: string | undefined;
        includeInactive: boolean;
    }): Promise<ShippingRate[]> {
        return this.prisma.shippingRate.findMany({
            where: {
                archivedAt: null,
                ...(input.includeInactive ? {} : { isActive: true }),
                ...(input.marketId ? { marketId: input.marketId } : {}),
                ...(input.warehouseId ? { warehouseId: input.warehouseId } : {}),
                ...(input.productId ? { productId: input.productId } : {}),
            },
            orderBy: [{ marketId: 'asc' }, { priority: 'desc' }, { createdAt: 'asc' }],
        });
    }

    findRate(id: string): Promise<ShippingRate | null> {
        return this.prisma.shippingRate.findFirst({ where: { id, archivedAt: null } });
    }

    /** A rate whether or not it was archived: only a permanent delete needs to see archived ones. */
    findRateIncludingArchived(id: string): Promise<ShippingRate | null> {
        return this.prisma.shippingRate.findUnique({ where: { id } });
    }

    /**
     * Deletes a rate for good, only if no order line was ever priced from it, in one
     * statement so a checkout cannot slip in between the check and the delete.
     * An order line keeps a copy of its rate (not a foreign key), found by the
     * `shipping.rateId` in its snapshot. Returns whether a row was deleted.
     */
    async deleteRateIfUnused(id: string): Promise<boolean> {
        const deleted = await this.prisma.$executeRaw`
            DELETE FROM "ShippingRate" r
            WHERE r."id" = ${id}::uuid
              AND NOT EXISTS (
                SELECT 1 FROM "OrderLine" ol
                WHERE ol."snapshot" -> 'shipping' ->> 'rateId' = r."id"::text
              )`;
        return deleted > 0;
    }

    /** Active rates tied to a warehouse: archiving it would leave them applying to nothing. */
    countActiveRatesForWarehouse(warehouseId: string): Promise<number> {
        return this.prisma.shippingRate.count({ where: { warehouseId, archivedAt: null, isActive: true } });
    }

    createRate(input: {
        marketId: string;
        warehouseId: string | null;
        providerName: string;
        productId: string | null;
        category: string | null;
        amount: string;
        perUnit: boolean;
        priority: number;
    }): Promise<ShippingRate> {
        const now = new Date();
        return this.prisma.shippingRate.create({
            data: {
                id: randomUUID(),
                ...input,
                amount: new Prisma.Decimal(input.amount),
                isActive: true,
                createdAt: now,
                updatedAt: now,
            },
        });
    }

    updateRate(
        id: string,
        data: { providerName?: string; amount?: string; perUnit?: boolean; priority?: number; isActive?: boolean },
    ): Promise<ShippingRate> {
        const { amount, ...rest } = data;
        return this.prisma.shippingRate.update({
            where: { id },
            data: {
                ...rest,
                ...(amount !== undefined ? { amount: new Prisma.Decimal(amount) } : {}),
                updatedAt: new Date(),
            },
        });
    }

    async archiveRate(id: string): Promise<void> {
        const now = new Date();
        await this.prisma.shippingRate.update({
            where: { id },
            data: { archivedAt: now, isActive: false, updatedAt: now },
        });
    }

    /** The countries a market covers (ISO codes, upper-case). */
    async marketCountryCodes(marketId: string): Promise<string[]> {
        const rows = await this.prisma.marketCountry.findMany({ where: { marketId }, select: { countryCode: true } });
        return rows.map((r) => r.countryCode.toUpperCase());
    }

    /** The markets of the live rates tied to a warehouse. */
    async marketsOfRatesTiedTo(warehouseId: string): Promise<string[]> {
        const rows = await this.prisma.shippingRate.findMany({
            where: { warehouseId, archivedAt: null },
            select: { marketId: true },
            distinct: ['marketId'],
        });
        return rows.map((r) => r.marketId);
    }

    // ── Existence checks the service uses before writing ────────────────────

    marketExists(id: string): Promise<boolean> {
        return this.prisma.market.count({ where: { id, archivedAt: null } }).then((n) => n > 0);
    }

    dropExists(id: string): Promise<boolean> {
        return this.prisma.drop.count({ where: { id } }).then((n) => n > 0);
    }

    organizationExists(id: string): Promise<boolean> {
        return this.prisma.organization.count({ where: { id } }).then((n) => n > 0);
    }

    warehouseCodeTaken(code: string): Promise<boolean> {
        return this.prisma.warehouse.count({ where: { code } }).then((n) => n > 0);
    }
}
