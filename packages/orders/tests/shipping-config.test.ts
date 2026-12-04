import { Prisma } from '@hitbox/database';
import {
    createShippingRateSchema,
    createWarehouseSchema,
    updateShippingRateSchema,
    updateWarehouseSchema,
} from '../src/dto/shipping-config.dto';
import { SHIPPING_AUDIT_EVENTS, ShippingConfigService } from '../src/service/shipping-config.service';

/** Warehouses and shipping rates: validation, existence checks and the audit trail. */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
const MARKET = '11111111-1111-4111-8111-111111111111';
const DROP = '22222222-2222-4222-8222-222222222222';
const WH = '33333333-3333-4333-8333-333333333333';
const ORG = '44444444-4444-4444-8444-444444444444';
const NOW = new Date('2026-12-04T10:00:00Z');

const warehouseRow = (over: Record<string, unknown> = {}) => ({
    id: WH, publicCode: null, name: 'Bengaluru', code: 'BLR-01', countryCode: 'IN', organizationId: null,
    isDefault: false, isActive: true, archivedAt: null, createdAt: NOW, updatedAt: NOW, ...over,
});
const rateRow = (over: Record<string, unknown> = {}) => ({
    id: 'r1', publicCode: null, marketId: MARKET, warehouseId: null, providerName: 'Delhivery', productId: null,
    category: null, amount: new Prisma.Decimal('50'), perUnit: false, priority: 0, isActive: true,
    archivedAt: null, createdAt: NOW, updatedAt: NOW, ...over,
});

function build(opts: {
    existingWarehouse?: unknown; existingRate?: unknown; codeTaken?: boolean; marketOk?: boolean; dropOk?: boolean; orgOk?: boolean;
    marketCountries?: string[]; tiedMarkets?: string[];
    tiedRates?: number; deleted?: boolean; goneAfter?: boolean; createFails?: unknown; updateFails?: unknown;
} = {}) {
    const config = {
        listWarehouses: jest.fn(async () => [warehouseRow()]),
        findWarehouse: jest.fn(async () => (opts.existingWarehouse === undefined ? warehouseRow() : opts.existingWarehouse)),
        createWarehouse: jest.fn(async (i: Record<string, unknown>) => {
            if (opts.createFails) throw opts.createFails;
            return warehouseRow(i);
        }),
        updateWarehouse: jest.fn(async (_id: string, _org: string | null, data: Record<string, unknown>) => {
            if (opts.updateFails) throw opts.updateFails;
            return warehouseRow(data);
        }),
        marketCountryCodes: jest.fn(async () => opts.marketCountries ?? ['IN']),
        marketsOfRatesTiedTo: jest.fn(async () => opts.tiedMarkets ?? []),
        countActiveRatesForWarehouse: jest.fn(async () => opts.tiedRates ?? 0),
        findRateIncludingArchived: jest.fn(async () => (opts.existingRate === undefined ? rateRow() : opts.existingRate)),
        deleteRateIfUnused: jest.fn(async () => opts.deleted ?? true),
        archiveWarehouse: jest.fn(async () => undefined),
        listRates: jest.fn(async () => [rateRow()]),
        findRate: jest.fn(async () => (opts.existingRate === undefined ? rateRow() : opts.existingRate)),
        createRate: jest.fn(async (i: Record<string, unknown>) => rateRow({ ...i, amount: new Prisma.Decimal(i.amount as string) })),
        updateRate: jest.fn(async (_id: string, d: Record<string, unknown>) => {
            if (opts.updateFails) throw opts.updateFails;
            return rateRow({ ...d, ...(d.amount !== undefined ? { amount: new Prisma.Decimal(d.amount as string) } : {}) });
        }),
        archiveRate: jest.fn(async () => undefined),
        marketExists: jest.fn(async () => opts.marketOk ?? true),
        dropExists: jest.fn(async () => opts.dropOk ?? true),
        organizationExists: jest.fn(async () => opts.orgOk ?? true),
        warehouseCodeTaken: jest.fn(async () => opts.codeTaken ?? false),
    };
    const audit = { record: jest.fn(async () => undefined) };
    const service = new ShippingConfigService({ config: config as never, audit, logger: silentLogger });
    return { service, config, audit };
}

describe('warehouse validation', () => {
    it('accepts a normal warehouse and defaults isDefault to false', () => {
        expect(createWarehouseSchema.parse({ name: 'Bengaluru', code: 'blr-01', countryCode: 'in' })).toMatchObject({
            name: 'Bengaluru', code: 'blr-01', countryCode: 'in', isDefault: false,
        });
    });

    it.each([
        ['an empty name', { name: '', code: 'BLR', countryCode: 'IN' }],
        ['a code with spaces', { name: 'x', code: 'BLR 01', countryCode: 'IN' }],
        ['a 3-letter country', { name: 'x', code: 'BLR', countryCode: 'IND' }],
        ['a numeric country', { name: 'x', code: 'BLR', countryCode: '12' }],
        ['an unknown field', { name: 'x', code: 'BLR', countryCode: 'IN', rogue: true }],
    ])('rejects %s', (_label, body) => {
        expect(createWarehouseSchema.safeParse(body).success).toBe(false);
    });

    it('an update needs at least one field and cannot move a warehouse to another organization', () => {
        expect(updateWarehouseSchema.safeParse({}).success).toBe(false);
        expect(updateWarehouseSchema.safeParse({ organizationId: ORG }).success).toBe(false);
        expect(updateWarehouseSchema.safeParse({ isActive: false }).success).toBe(true);
    });
});

describe('shipping rate validation', () => {
    const base = { marketId: MARKET, providerName: 'Delhivery', amount: '50.00' };

    it('accepts a market-wide rate, a category rate and a drop rate', () => {
        expect(createShippingRateSchema.safeParse(base).success).toBe(true);
        expect(createShippingRateSchema.safeParse({ ...base, category: 'POSTER' }).success).toBe(true);
        expect(createShippingRateSchema.safeParse({ ...base, productId: DROP }).success).toBe(true);
    });

    it('refuses a rate aimed at both a drop and a category', () => {
        expect(createShippingRateSchema.safeParse({ ...base, productId: DROP, category: 'POSTER' }).success).toBe(false);
    });

    it.each(['12.345', '-5', 'abc', '', '1e3'])('refuses the amount %s', (amount) => {
        expect(createShippingRateSchema.safeParse({ ...base, amount }).success).toBe(false);
    });

    it('allows a zero amount (free shipping for that target) and defaults perUnit and priority', () => {
        expect(createShippingRateSchema.parse({ ...base, amount: '0' })).toMatchObject({ amount: '0', perUnit: false, priority: 0 });
    });

    it('an update cannot retarget a rate: it cannot change market, drop or category', () => {
        for (const field of [{ marketId: MARKET }, { productId: DROP }, { category: 'X' }, { warehouseId: WH }]) {
            expect(updateShippingRateSchema.safeParse(field).success).toBe(false);
        }
        expect(updateShippingRateSchema.safeParse({ amount: '10.00', perUnit: true }).success).toBe(true);
    });
});

describe('ShippingConfigService: warehouses', () => {
    it('creates one with the code and country upper-cased, and audits it', async () => {
        const { service, config, audit } = build();
        const view = await service.createWarehouse(
            { name: 'Bengaluru', code: 'blr-01', countryCode: 'in', isDefault: true } as never, 'staff-1',
        );
        expect(config.createWarehouse).toHaveBeenCalledWith(expect.objectContaining({ code: 'BLR-01', countryCode: 'IN', isDefault: true, organizationId: null }));
        expect(view).toMatchObject({ code: 'BLR-01', countryCode: 'IN' });
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
            eventType: SHIPPING_AUDIT_EVENTS.WAREHOUSE_CREATE,
            actor: { type: 'HITBOX_EMPLOYEE', id: 'staff-1' },
            resource: { type: 'Warehouse', id: WH },
            result: 'SUCCESS',
        }));
    });

    it('refuses a code that is already used, even by an archived warehouse', async () => {
        const { service, config } = build({ codeTaken: true });
        await expect(service.createWarehouse({ name: 'x', code: 'blr-01', countryCode: 'IN', isDefault: false } as never, 's')).rejects.toMatchObject({
            statusCode: 409, code: 'ORDERS_WAREHOUSE_CODE_TAKEN',
        });
        expect(config.warehouseCodeTaken).toHaveBeenCalledWith('BLR-01');
        expect(config.createWarehouse).not.toHaveBeenCalled();
    });

    it('refuses an organization that does not exist', async () => {
        const { service, config } = build({ orgOk: false });
        await expect(service.createWarehouse({ name: 'x', code: 'BLR', countryCode: 'IN', isDefault: false, organizationId: ORG } as never, 's')).rejects.toMatchObject({
            statusCode: 404, code: 'ORDERS_SHIPPING_REFERENCE_NOT_FOUND',
        });
        expect(config.createWarehouse).not.toHaveBeenCalled();
    });

    it('updates, keeping the warehouse\'s organization for the default switch, and audits before and after', async () => {
        const { service, config, audit } = build({ existingWarehouse: warehouseRow({ organizationId: ORG }) });
        await service.updateWarehouse(WH, { isDefault: true } as never, 'staff-1');
        expect(config.updateWarehouse).toHaveBeenCalledWith(WH, ORG, { isDefault: true });
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
            eventType: SHIPPING_AUDIT_EVENTS.WAREHOUSE_UPDATE, organizationId: ORG,
            beforeState: expect.objectContaining({ isDefault: false }),
            afterState: expect.objectContaining({ isDefault: true }),
        }));
    });

    it('an unknown or archived warehouse is a 404 and nothing is written', async () => {
        const { service, config, audit } = build({ existingWarehouse: null });
        await expect(service.updateWarehouse(WH, { isActive: false } as never, 's')).rejects.toMatchObject({ statusCode: 404, code: 'ORDERS_WAREHOUSE_NOT_FOUND' });
        await expect(service.archiveWarehouse(WH, 's')).rejects.toMatchObject({ statusCode: 404 });
        expect(config.updateWarehouse).not.toHaveBeenCalled();
        expect(config.archiveWarehouse).not.toHaveBeenCalled();
        expect(audit.record).not.toHaveBeenCalled();
    });

    it('archiving is a soft delete and is audited', async () => {
        const { service, config, audit } = build();
        await service.archiveWarehouse(WH, 'staff-1');
        expect(config.archiveWarehouse).toHaveBeenCalledWith(WH);
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: SHIPPING_AUDIT_EVENTS.WAREHOUSE_ARCHIVE }));
    });
});

describe('ShippingConfigService: rates', () => {
    const dto = { marketId: MARKET, providerName: 'Delhivery', amount: '50.00', perUnit: false, priority: 0 };

    it('creates a rate, returning money as a 2-decimal string, and audits it', async () => {
        const { service, config, audit } = build();
        const view = await service.createRate({ ...dto, category: 'POSTER' } as never, 'staff-1');
        expect(config.createRate).toHaveBeenCalledWith(expect.objectContaining({ marketId: MARKET, category: 'POSTER', productId: null, warehouseId: null, amount: '50.00' }));
        expect(view.amount).toBe('50.00');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: SHIPPING_AUDIT_EVENTS.RATE_CREATE, resource: { type: 'ShippingRate', id: 'r1' } }));
    });

    it.each([
        ['market', { marketOk: false }, {}],
        ['drop', { dropOk: false }, { productId: DROP }],
    ])('refuses a rate for a %s that does not exist', async (_name, opts, extra) => {
        const { service, config } = build(opts);
        await expect(service.createRate({ ...dto, ...extra } as never, 's')).rejects.toMatchObject({
            statusCode: 404, code: 'ORDERS_SHIPPING_REFERENCE_NOT_FOUND',
        });
        expect(config.createRate).not.toHaveBeenCalled();
    });

    it('refuses a warehouse that does not exist', async () => {
        const { service, config } = build({ existingWarehouse: null });
        await expect(service.createRate({ ...dto, warehouseId: WH } as never, 's')).rejects.toMatchObject({ code: 'ORDERS_SHIPPING_REFERENCE_NOT_FOUND' });
        expect(config.createRate).not.toHaveBeenCalled();
    });

    it('updates the amount and audits the change from the old value to the new', async () => {
        const { service, audit } = build();
        const view = await service.updateRate('r1', { amount: '75.5' } as never, 'staff-1');
        expect(view.amount).toBe('75.50');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
            eventType: SHIPPING_AUDIT_EVENTS.RATE_UPDATE,
            beforeState: expect.objectContaining({ amount: '50.00' }),
            afterState: expect.objectContaining({ amount: '75.50' }),
        }));
    });

    it('an unknown rate is a 404 and nothing is written', async () => {
        const { service, config } = build({ existingRate: null });
        await expect(service.updateRate('r1', { isActive: false } as never, 's')).rejects.toMatchObject({ statusCode: 404, code: 'ORDERS_SHIPPING_RATE_NOT_FOUND' });
        await expect(service.archiveRate('r1', 's')).rejects.toMatchObject({ statusCode: 404 });
        expect(config.updateRate).not.toHaveBeenCalled();
        expect(config.archiveRate).not.toHaveBeenCalled();
    });

    it('archiving a rate is audited and never touches orders (they hold their own copy)', async () => {
        const { service, config, audit } = build();
        await service.archiveRate('r1', 'staff-1');
        expect(config.archiveRate).toHaveBeenCalledWith('r1');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: SHIPPING_AUDIT_EVENTS.RATE_ARCHIVE }));
    });
});

describe('ShippingConfigService: review fixes', () => {
    it('two creates with the same code: the database clash is a 409, not a 500', async () => {
        const { service, audit } = build({ createFails: { code: 'P2002' } });
        await expect(service.createWarehouse({ name: 'x', code: 'blr', countryCode: 'IN', isDefault: false } as never, 's'))
            .rejects.toMatchObject({ statusCode: 409, code: 'ORDERS_WAREHOUSE_CODE_TAKEN' });
        expect(audit.record).not.toHaveBeenCalled();
    });

    it('a row archived between the lookup and the write is a 404, not a 500', async () => {
        const w = build({ updateFails: { code: 'P2025' } });
        await expect(w.service.updateWarehouse(WH, { name: 'y' } as never, 's')).rejects.toMatchObject({ statusCode: 404, code: 'ORDERS_WAREHOUSE_NOT_FOUND' });
        const r = build({ updateFails: { code: 'P2025' } });
        await expect(r.service.updateRate('r1', { amount: '1' } as never, 's')).rejects.toMatchObject({ statusCode: 404, code: 'ORDERS_SHIPPING_RATE_NOT_FOUND' });
    });

    it('any other database error is not disguised', async () => {
        const { service } = build({ createFails: new Error('connection lost') });
        await expect(service.createWarehouse({ name: 'x', code: 'blr', countryCode: 'IN', isDefault: false } as never, 's'))
            .rejects.toThrow('connection lost');
    });

    it('deactivating a warehouse also stops it being the default', async () => {
        const { service, config } = build();
        await service.updateWarehouse(WH, { isActive: false } as never, 's');
        expect(config.updateWarehouse).toHaveBeenCalledWith(WH, null, { isActive: false, isDefault: false });
    });

    it('a warehouse cannot be set default and inactive in one request', () => {
        expect(updateWarehouseSchema.safeParse({ isDefault: true, isActive: false }).success).toBe(false);
        expect(updateWarehouseSchema.safeParse({ isDefault: true, isActive: true }).success).toBe(true);
    });

    it('refuses to archive a warehouse that active rates are tied to', async () => {
        const { service, config, audit } = build({ tiedRates: 2 });
        await expect(service.archiveWarehouse(WH, 's')).rejects.toMatchObject({
            statusCode: 409, code: 'ORDERS_WAREHOUSE_HAS_RATES', details: { activeRates: 2 },
        });
        expect(config.archiveWarehouse).not.toHaveBeenCalled();
        expect(audit.record).not.toHaveBeenCalled();
    });
});

describe('ShippingConfigService: permanent delete of a rate', () => {
    it('deletes an unused rate for good and audits it', async () => {
        const { service, config, audit } = build();
        await service.deleteRate('r1', 'staff-1');
        expect(config.deleteRateIfUnused).toHaveBeenCalledWith('r1');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
            eventType: SHIPPING_AUDIT_EVENTS.RATE_DELETE,
            actor: { type: 'HITBOX_EMPLOYEE', id: 'staff-1' },
            beforeState: expect.objectContaining({ amount: '50.00' }),
            afterState: { deleted: true },
        }));
    });

    it('a rate that priced an order is refused with 409 and stays', async () => {
        const { service, audit } = build({ deleted: false });
        await expect(service.deleteRate('r1', 's')).rejects.toMatchObject({ statusCode: 409, code: 'ORDERS_SHIPPING_RATE_IN_USE' });
        expect(audit.record).not.toHaveBeenCalled();
    });

    it('an unknown rate is a 404, and an archived one can still be deleted', async () => {
        const missing = build({ existingRate: null });
        await expect(missing.service.deleteRate('r1', 's')).rejects.toMatchObject({ statusCode: 404, code: 'ORDERS_SHIPPING_RATE_NOT_FOUND' });
        expect(missing.config.deleteRateIfUnused).not.toHaveBeenCalled();

        const archived = build({ existingRate: rateRow({ archivedAt: NOW, isActive: false }) });
        await archived.service.deleteRate('r1', 's');
        expect(archived.config.deleteRateIfUnused).toHaveBeenCalled();
    });
});

describe('DELETE /shipping/rates/:id', () => {
    const run = async (query: Record<string, string>) => {
        const { ShippingConfigController } = await import('../src/controller/shipping-config.controller');
        const service = { archiveRate: jest.fn(async () => undefined), deleteRate: jest.fn(async () => undefined) };
        const controller = new ShippingConfigController(service as never, (async () => ({ userId: 'staff-1' })) as never);
        const res = { status: jest.fn().mockReturnThis(), end: jest.fn(), json: jest.fn() };
        await new Promise<void>((resolve, reject) => {
            (controller.archiveRate as unknown as (...a: unknown[]) => void)(
                { params: { id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb' }, query },
                { ...res, end: () => { res.end(); resolve(); } },
                (e: unknown) => reject(e),
            );
        });
        return { service, res };
    };

    it('archives by default', async () => {
        const { service, res } = await run({});
        expect(service.archiveRate).toHaveBeenCalledWith('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'staff-1');
        expect(service.deleteRate).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(204);
    });

    it('?permanent=true deletes for good', async () => {
        const { service } = await run({ permanent: 'true' });
        expect(service.deleteRate).toHaveBeenCalledWith('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'staff-1');
        expect(service.archiveRate).not.toHaveBeenCalled();
    });
});

describe('ShippingConfigRepository.deleteRateIfUnused', () => {
    it('is one statement that only deletes a rate no order line snapshot names', async () => {
        const { ShippingConfigRepository } = await import('../src/repository/shipping-config.repository');
        const exec = jest.fn(async (..._args: unknown[]) => 1);
        const repo = new ShippingConfigRepository({ $executeRaw: exec } as never);
        expect(await repo.deleteRateIfUnused('r1')).toBe(true);
        const sql = (exec.mock.calls[0]![0] as string[]).join('?');
        expect(sql).toContain('DELETE FROM "ShippingRate"');
        expect(sql).toContain('NOT EXISTS');
        expect(sql).toContain("'shipping' ->> 'rateId'");

        const used = new ShippingConfigRepository({ $executeRaw: async () => 0 } as never);
        expect(await used.deleteRateIfUnused('r1')).toBe(false);
    });
});

describe('a warehouse must be in the country of the market it ships for', () => {
    const dto = { marketId: MARKET, providerName: 'UPS', amount: '10.00', perUnit: false, priority: 0, warehouseId: WH };

    it('refuses a rate that ties a Kolkata warehouse to a US market', async () => {
        const { service, config } = build({ existingWarehouse: warehouseRow({ countryCode: 'IN', code: 'KOL-01' }), marketCountries: ['US'] });
        await expect(service.createRate(dto as never, 's')).rejects.toMatchObject({
            statusCode: 400,
            code: 'ORDERS_WAREHOUSE_COUNTRY_MISMATCH',
            details: { warehouseCountry: 'IN', marketCountries: ['US'] },
        });
        expect(config.createRate).not.toHaveBeenCalled();
    });

    it('accepts a warehouse whose country the market covers (also one of several countries)', async () => {
        const { service, config } = build({ existingWarehouse: warehouseRow({ countryCode: 'DE' }), marketCountries: ['FR', 'DE', 'IT'] });
        await service.createRate(dto as never, 's');
        expect(config.createRate).toHaveBeenCalledWith(expect.objectContaining({ warehouseId: WH }));
    });

    it('a rate without a warehouse is not subject to the rule', async () => {
        const { service, config } = build({ marketCountries: ['US'] });
        await service.createRate({ ...dto, warehouseId: undefined } as never, 's');
        expect(config.createRate).toHaveBeenCalled();
        expect(config.marketCountryCodes).not.toHaveBeenCalled();
    });

    it('refuses moving a warehouse to a country that the markets of its rates do not cover', async () => {
        const { service, config } = build({ tiedMarkets: [MARKET], marketCountries: ['IN'] });
        await expect(service.updateWarehouse(WH, { countryCode: 'us' } as never, 's')).rejects.toMatchObject({
            statusCode: 409, code: 'ORDERS_WAREHOUSE_COUNTRY_MISMATCH', details: { countryCode: 'US' },
        });
        expect(config.updateWarehouse).not.toHaveBeenCalled();
    });

    it('allows moving it when no rate is tied, or when the markets cover the new country', async () => {
        const free = build();
        await free.service.updateWarehouse(WH, { countryCode: 'us' } as never, 's');
        expect(free.config.updateWarehouse).toHaveBeenCalled();
        const covered = build({ tiedMarkets: [MARKET], marketCountries: ['IN', 'US'] });
        await covered.service.updateWarehouse(WH, { countryCode: 'us' } as never, 's');
        expect(covered.config.updateWarehouse).toHaveBeenCalled();
    });

    it('listing for a market only offers warehouses in its countries', async () => {
        const { ShippingConfigRepository } = await import('../src/repository/shipping-config.repository');
        const findMany = jest.fn(async () => []);
        const repo = new ShippingConfigRepository({
            marketCountry: { findMany: async () => [{ countryCode: 'us' }, { countryCode: 'CA' }] },
            warehouse: { findMany },
        } as never);
        await repo.listWarehouses({ marketId: MARKET, includeInactive: false });
        expect((findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where).toMatchObject({
            countryCode: { in: ['US', 'CA'] }, archivedAt: null, isActive: true,
        });
    });
});

describe('checkout picks a warehouse in the country of the market', () => {
    async function context(countries: string[]) {
        const { OrderWriteRepository } = await import('../src/repository/order-write.repository');
        const warehouseFind = jest.fn(async () => ({ id: 'w-us' }));
        const prisma = {
            marketCountry: { findMany: jest.fn(async () => countries.map((countryCode) => ({ countryCode }))) },
            warehouse: { findFirst: warehouseFind },
            shippingRate: { findMany: jest.fn(async () => []) },
        };
        const repo = new OrderWriteRepository(prisma as never);
        const result = await (repo as unknown as {
            loadShippingContext(o: string | null, m: string | null): Promise<{ warehouseId: string | null }>;
        }).loadShippingContext(ORG, MARKET);
        return { result, warehouseFind };
    }

    it('only considers warehouses located in one of the countries of the market', async () => {
        const { result, warehouseFind } = await context(['us']);
        expect(result.warehouseId).toBe('w-us');
        expect((warehouseFind.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where).toMatchObject({
            countryCode: { in: ['US'] }, isActive: true, archivedAt: null,
        });
    });

    it('a market with no countries has no warehouse, so no rate tied to a warehouse applies', async () => {
        const { result, warehouseFind } = await context([]);
        expect(result.warehouseId).toBeNull();
        expect(warehouseFind).not.toHaveBeenCalled();
    });
});
