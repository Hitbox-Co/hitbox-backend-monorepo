import { randomUUID } from 'node:crypto';
import type { ShippingRate, Warehouse } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import type { Logger } from 'pino';
import { SHIPPING_ERROR_CODES } from '../constants/orders.constant';
import type { IOrdersAuditRecorder } from '../domain/interfaces/audit-recorder.port';
import type {
    CreateShippingRateDto,
    CreateWarehouseDto,
    ListShippingRatesQuery,
    ListWarehousesQuery,
    ShippingRateView,
    UpdateShippingRateDto,
    UpdateWarehouseDto,
    WarehouseView,
} from '../dto/shipping-config.dto';
import type { ShippingConfigRepository } from '../repository/shipping-config.repository';

export const SHIPPING_AUDIT_EVENTS = {
    WAREHOUSE_CREATE: 'shipping.warehouse.create',
    WAREHOUSE_UPDATE: 'shipping.warehouse.update',
    WAREHOUSE_ARCHIVE: 'shipping.warehouse.archive',
    RATE_CREATE: 'shipping.rate.create',
    RATE_UPDATE: 'shipping.rate.update',
    RATE_ARCHIVE: 'shipping.rate.archive',
    RATE_DELETE: 'shipping.rate.delete',
} as const;

/** True for a Prisma error with this code (P2002 unique clash, P2025 row gone) without importing its class. */
const hasPrismaCode = (error: unknown, code: string): boolean =>
    typeof error === 'object' && error !== null && (error as { code?: unknown }).code === code;

export interface ShippingConfigServiceDeps {
    config: ShippingConfigRepository;
    audit: IOrdersAuditRecorder;
    logger: Logger;
}

const warehouseView = (w: Warehouse): WarehouseView => ({
    id: w.id,
    name: w.name,
    code: w.code,
    countryCode: w.countryCode,
    organizationId: w.organizationId,
    isDefault: w.isDefault,
    isActive: w.isActive,
    createdAt: w.createdAt.toISOString(),
    updatedAt: w.updatedAt.toISOString(),
});

const rateView = (r: ShippingRate): ShippingRateView => ({
    id: r.id,
    marketId: r.marketId,
    warehouseId: r.warehouseId,
    providerName: r.providerName,
    productId: r.productId,
    category: r.category,
    amount: r.amount.toFixed(2),
    perUnit: r.perUnit,
    priority: r.priority,
    isActive: r.isActive,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
});

/**
 * Warehouses and shipping rates: what the platform charges to ship a line, and from
 * where. Platform-wide staff manage them (the routes are `globalOnly`); every change
 * is audited. Editing or removing a rate never changes an order already placed,
 * because each order line stored the shipping it was charged.
 */
export class ShippingConfigService {
    constructor(private readonly deps: ShippingConfigServiceDeps) { }

    // ── Warehouses ──────────────────────────────────────────────────────────

    async listWarehouses(query: ListWarehousesQuery): Promise<WarehouseView[]> {
        return (await this.deps.config.listWarehouses(query)).map(warehouseView);
    }

    async createWarehouse(dto: CreateWarehouseDto, actorId: string): Promise<WarehouseView> {
        const code = dto.code.toUpperCase();
        if (await this.deps.config.warehouseCodeTaken(code)) {
            throw AppError.conflict(`A warehouse with code ${code} already exists.`, SHIPPING_ERROR_CODES.WAREHOUSE_CODE_TAKEN);
        }
        if (dto.organizationId && !(await this.deps.config.organizationExists(dto.organizationId))) {
            throw AppError.notFound(`Organization ${dto.organizationId} not found.`, SHIPPING_ERROR_CODES.REFERENCE_NOT_FOUND);
        }
        let created: Warehouse;
        try {
            created = await this.deps.config.createWarehouse({
                name: dto.name,
                code,
                countryCode: dto.countryCode.toUpperCase(),
                organizationId: dto.organizationId ?? null,
                isDefault: dto.isDefault,
            });
        } catch (error) {
            // Two requests with the same code both passed the check above: the database decides.
            if (hasPrismaCode(error, 'P2002')) {
                throw AppError.conflict(`A warehouse with code ${code} already exists.`, SHIPPING_ERROR_CODES.WAREHOUSE_CODE_TAKEN);
            }
            throw error;
        }
        await this.audit(SHIPPING_AUDIT_EVENTS.WAREHOUSE_CREATE, actorId, 'Warehouse', created.id, null, warehouseView(created), created.organizationId);
        return warehouseView(created);
    }

    async updateWarehouse(id: string, dto: UpdateWarehouseDto, actorId: string): Promise<WarehouseView> {
        const existing = await this.requireWarehouse(id);
        // Moving a warehouse to another country must not strand the rates tied to it in
        // markets that do not include that country (a US market shipping from Kolkata).
        if (dto.countryCode !== undefined) {
            const country = dto.countryCode.toUpperCase();
            if (country !== existing.countryCode) {
                for (const marketId of await this.deps.config.marketsOfRatesTiedTo(id)) {
                    const countries = await this.deps.config.marketCountryCodes(marketId);
                    if (!countries.includes(country)) {
                        throw AppError.conflict(
                            `Rates in a market that does not include ${country} are tied to this warehouse. ` +
                            'Archive or retarget those rates before moving it to another country.',
                            SHIPPING_ERROR_CODES.WAREHOUSE_COUNTRY_MISMATCH,
                            { marketId, countryCode: country },
                        );
                    }
                }
            }
        }
        // An inactive warehouse is never used, so it cannot stay the default.
        const isDefault = dto.isActive === false ? false : dto.isDefault;
        const updated = await this.deps.config
            .updateWarehouse(id, existing.organizationId, {
                ...(dto.name !== undefined ? { name: dto.name } : {}),
                ...(dto.countryCode !== undefined ? { countryCode: dto.countryCode.toUpperCase() } : {}),
                ...(isDefault !== undefined ? { isDefault } : {}),
                ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
            })
            .catch((error: unknown) => {
                // Archived by someone else between the lookup and the write.
                if (hasPrismaCode(error, 'P2025')) {
                    throw AppError.notFound(`Warehouse ${id} not found.`, SHIPPING_ERROR_CODES.WAREHOUSE_NOT_FOUND);
                }
                throw error;
            });
        await this.audit(SHIPPING_AUDIT_EVENTS.WAREHOUSE_UPDATE, actorId, 'Warehouse', id, warehouseView(existing), warehouseView(updated), existing.organizationId);
        return warehouseView(updated);
    }

    async archiveWarehouse(id: string, actorId: string): Promise<void> {
        const existing = await this.requireWarehouse(id);
        const tied = await this.deps.config.countActiveRatesForWarehouse(id);
        if (tied > 0) {
            throw AppError.conflict(
                `${tied} active shipping rate${tied === 1 ? ' is' : 's are'} tied to this warehouse and would never apply once it is archived. ` +
                'Archive or retarget those rates first.',
                SHIPPING_ERROR_CODES.WAREHOUSE_HAS_RATES,
                { activeRates: tied },
            );
        }
        await this.deps.config.archiveWarehouse(id);
        await this.audit(SHIPPING_AUDIT_EVENTS.WAREHOUSE_ARCHIVE, actorId, 'Warehouse', id, warehouseView(existing), { archived: true }, existing.organizationId);
    }

    // ── Rates ───────────────────────────────────────────────────────────────

    async listRates(query: ListShippingRatesQuery): Promise<ShippingRateView[]> {
        return (await this.deps.config.listRates(query)).map(rateView);
    }

    async createRate(dto: CreateShippingRateDto, actorId: string): Promise<ShippingRateView> {
        if (!(await this.deps.config.marketExists(dto.marketId))) {
            throw AppError.notFound(`Market ${dto.marketId} not found.`, SHIPPING_ERROR_CODES.REFERENCE_NOT_FOUND);
        }
        if (dto.warehouseId) {
            const warehouse = await this.requireWarehouse(dto.warehouseId, SHIPPING_ERROR_CODES.REFERENCE_NOT_FOUND);
            await this.requireWarehouseServesMarket(warehouse, dto.marketId);
        }
        if (dto.productId && !(await this.deps.config.dropExists(dto.productId))) {
            throw AppError.notFound(`Drop ${dto.productId} not found.`, SHIPPING_ERROR_CODES.REFERENCE_NOT_FOUND);
        }
        const created = await this.deps.config.createRate({
            marketId: dto.marketId,
            warehouseId: dto.warehouseId ?? null,
            providerName: dto.providerName,
            productId: dto.productId ?? null,
            category: dto.category ?? null,
            amount: dto.amount,
            perUnit: dto.perUnit,
            priority: dto.priority,
        });
        await this.audit(SHIPPING_AUDIT_EVENTS.RATE_CREATE, actorId, 'ShippingRate', created.id, null, rateView(created), null);
        return rateView(created);
    }

    async updateRate(id: string, dto: UpdateShippingRateDto, actorId: string): Promise<ShippingRateView> {
        const existing = await this.requireRate(id);
        const updated = await this.deps.config
            .updateRate(id, {
                ...(dto.providerName !== undefined ? { providerName: dto.providerName } : {}),
                ...(dto.amount !== undefined ? { amount: dto.amount } : {}),
                ...(dto.perUnit !== undefined ? { perUnit: dto.perUnit } : {}),
                ...(dto.priority !== undefined ? { priority: dto.priority } : {}),
                ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
            })
            .catch((error: unknown) => {
                if (hasPrismaCode(error, 'P2025')) {
                    throw AppError.notFound('Shipping rate not found.', SHIPPING_ERROR_CODES.RATE_NOT_FOUND);
                }
                throw error;
            });
        await this.audit(SHIPPING_AUDIT_EVENTS.RATE_UPDATE, actorId, 'ShippingRate', id, rateView(existing), rateView(updated), null);
        return rateView(updated);
    }

    async archiveRate(id: string, actorId: string): Promise<void> {
        const existing = await this.requireRate(id);
        await this.deps.config.archiveRate(id);
        await this.audit(SHIPPING_AUDIT_EVENTS.RATE_ARCHIVE, actorId, 'ShippingRate', id, rateView(existing), { archived: true }, null);
    }

    /**
     * Removes a rate for good, only when no order line was ever priced from it. A rate
     * that was used stays (archive it): an old order's shipping can then still be traced
     * to the rate that set it. An already archived rate can be deleted too.
     */
    async deleteRate(id: string, actorId: string): Promise<void> {
        const existing = await this.deps.config.findRateIncludingArchived(id);
        if (!existing) throw AppError.notFound('Shipping rate not found.', SHIPPING_ERROR_CODES.RATE_NOT_FOUND);
        const deleted = await this.deps.config.deleteRateIfUnused(id);
        if (!deleted) {
            // Gone already (a concurrent delete), or used: say which.
            if (!(await this.deps.config.findRateIncludingArchived(id))) {
                throw AppError.notFound('Shipping rate not found.', SHIPPING_ERROR_CODES.RATE_NOT_FOUND);
            }
            throw AppError.conflict(
                'This rate has priced an order, so it cannot be deleted for good. Archive it instead (DELETE without ?permanent=true).',
                SHIPPING_ERROR_CODES.RATE_IN_USE,
            );
        }
        await this.audit(SHIPPING_AUDIT_EVENTS.RATE_DELETE, actorId, 'ShippingRate', id, rateView(existing), { deleted: true }, null);
    }

    // ── helpers ─────────────────────────────────────────────────────────────

    private async requireWarehouse(id: string, code: string = SHIPPING_ERROR_CODES.WAREHOUSE_NOT_FOUND): Promise<Warehouse> {
        const found = await this.deps.config.findWarehouse(id);
        if (!found) throw AppError.notFound(`Warehouse ${id} not found.`, code);
        return found;
    }

    /** A warehouse can only ship for a market that covers its own country. */
    private async requireWarehouseServesMarket(warehouse: Warehouse, marketId: string): Promise<void> {
        const countries = await this.deps.config.marketCountryCodes(marketId);
        if (!countries.includes(warehouse.countryCode.toUpperCase())) {
            throw AppError.badRequest(
                `Warehouse ${warehouse.code} is in ${warehouse.countryCode}, which is not one of this market's countries ` +
                `(${countries.join(', ') || 'none'}). Pick a warehouse in the market's country, or leave the warehouse out.`,
                SHIPPING_ERROR_CODES.WAREHOUSE_COUNTRY_MISMATCH,
                { warehouseId: warehouse.id, warehouseCountry: warehouse.countryCode, marketCountries: countries },
            );
        }
    }

    private async requireRate(id: string): Promise<ShippingRate> {
        const found = await this.deps.config.findRate(id);
        if (!found) throw AppError.notFound('Shipping rate not found.', SHIPPING_ERROR_CODES.RATE_NOT_FOUND);
        return found;
    }

    private audit(
        eventType: string,
        actorId: string,
        resourceType: string,
        resourceId: string,
        before: unknown,
        after: unknown,
        organizationId: string | null,
    ): Promise<void> {
        return this.deps.audit.record({
            eventType,
            actor: { type: 'HITBOX_EMPLOYEE', id: actorId },
            result: 'SUCCESS',
            organizationId,
            resource: { type: resourceType, id: resourceId },
            beforeState: before as never,
            afterState: after as never,
            correlationId: randomUUID(),
        });
    }
}
