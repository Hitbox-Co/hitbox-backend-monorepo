import { describe, expect, it, jest } from '@jest/globals';
import { createCouponsSchema, createDiscountSchema, ruleProblem } from '../src/dto/discounts.dto';
import { DiscountAdminService } from '../src/service/discount-admin.service';

const MARKET = '11111111-1111-4111-8111-111111111111';

describe('discount rules', () => {
    it('a percentage needs its percentage, a fixed discount needs an amount and currency per market', () => {
        expect(ruleProblem({ type: 'PERCENTAGE' })).toMatch(/percentBps/);
        expect(ruleProblem({ type: 'PERCENTAGE', percentBps: 1000 })).toBeNull();
        expect(ruleProblem({ type: 'FIXED_AMOUNT', markets: [] })).toMatch(/market/);
        expect(ruleProblem({ type: 'FIXED_AMOUNT', markets: [{ fixedMinor: 500, currency: null }] })).toMatch(/currency/);
        expect(ruleProblem({ type: 'FIXED_AMOUNT', markets: [{ fixedMinor: 500, currency: 'INR' }] })).toBeNull();
        expect(ruleProblem({ type: 'FREE_SHIPPING' })).toBeNull();
    });

    it('the window must run forwards, and a product-scoped discount needs a target', () => {
        expect(ruleProblem({ type: 'FREE_SHIPPING', startsAt: new Date(2), endsAt: new Date(1) })).toMatch(/endsAt/);
        expect(ruleProblem({ type: 'FREE_SHIPPING', scope: 'PRODUCT', targets: [] })).toMatch(/target/);
    });

    it('percent is capped at 100% and campaign keys are tidy', () => {
        const ok = { campaignKey: 'DIWALI-26', name: 'Diwali', type: 'PERCENTAGE', percentBps: 1000 };
        expect(createDiscountSchema.safeParse(ok).success).toBe(true);
        expect(createDiscountSchema.safeParse({ ...ok, percentBps: 10_001 }).success).toBe(false);
        expect(createDiscountSchema.safeParse({ ...ok, campaignKey: 'bad key!' }).success).toBe(false);
    });

    it('coupons: exactly one of a code, a list or a generated batch', () => {
        expect(createCouponsSchema.safeParse({ code: 'SAVE10' }).success).toBe(true);
        expect(createCouponsSchema.safeParse({ generate: { count: 5 } }).success).toBe(true);
        expect(createCouponsSchema.safeParse({}).success).toBe(false);
        expect(createCouponsSchema.safeParse({ code: 'SAVE10', generate: { count: 5 } }).success).toBe(false);
        expect(createCouponsSchema.safeParse({ generate: { count: 5000 } }).success).toBe(false);
    });
});

describe('DiscountAdminService', () => {
    function build(over: { existingCodes?: string[]; status?: string; keyTaken?: boolean } = {}) {
        const discount = {
            id: 'd1', campaignKey: 'X', name: 'X', description: null, type: 'PERCENTAGE', scope: 'ORDER', percentBps: 1000,
            maxDiscountMinor: null, minOrderMinor: null, status: over.status ?? 'ACTIVE', startsAt: null, endsAt: null,
            firstOrderOnly: false, newUserOnly: false, newUserWindowDays: 30, combinable: false, isAutomatic: false,
            priority: 0, maxRedemptions: null, maxPerUser: null, targets: [], markets: [], createdAt: new Date(), updatedAt: new Date(),
        };
        const admin: any = {
            find: jest.fn(async () => discount),
            campaignKeyTaken: jest.fn(async () => over.keyTaken ?? false),
            create: jest.fn(async () => discount),
            update: jest.fn(async (_id: string, dto: any) => ({ ...discount, ...dto })),
            existingCodes: jest.fn(async () => over.existingCodes ?? []),
            createCoupons: jest.fn(async (_id: string, codes: string[]) => codes.length),
            findCoupon: jest.fn(),
            usageSummary: jest.fn(async () => ({ orders: 0, amountMinor: 0 })),
        };
        const audit = { record: jest.fn(async () => undefined) };
        return { service: new DiscountAdminService({ admin, audit } as never), admin, audit };
    }

    it('creating a discount is audited with the actor', async () => {
        const { service, audit } = build();
        await service.create({ campaignKey: 'X', name: 'X', type: 'PERCENTAGE', percentBps: 1000, scope: 'ORDER', status: 'DRAFT', firstOrderOnly: false, newUserOnly: false, newUserWindowDays: 30, combinable: false, isAutomatic: false, priority: 0, targets: [], markets: [] } as never, 'staff-1');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'discount.create', actor: { type: 'HITBOX_EMPLOYEE', id: 'staff-1' } }));
    });

    it('a duplicate campaign key is a 409', async () => {
        const { service } = build({ keyTaken: true });
        await expect(service.create({ campaignKey: 'X', name: 'X', type: 'FREE_SHIPPING', scope: 'ORDER', status: 'DRAFT', firstOrderOnly: false, newUserOnly: false, newUserWindowDays: 30, combinable: false, isAutomatic: false, priority: 0, targets: [], markets: [] } as never, 'a'))
            .rejects.toMatchObject({ statusCode: 409, code: 'DISCOUNT_CAMPAIGN_KEY_TAKEN' });
    });

    it('an archived discount cannot be edited or given codes', async () => {
        const { service } = build({ status: 'ARCHIVED' });
        await expect(service.update('d1', { name: 'new' }, 'a')).rejects.toMatchObject({ code: 'DISCOUNT_INVALID_RULE' });
        await expect(service.createCoupons('d1', { code: 'ABC123' } as never, 'a')).rejects.toMatchObject({ code: 'DISCOUNT_INVALID_RULE' });
    });

    it('archiving is a status change and is audited as an archive', async () => {
        const { service, audit } = build();
        await service.archive('d1', 'staff-1');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ eventType: 'discount.archive' }));
    });

    it('typed codes are stored upper-case and a clash is a 409 listing the codes', async () => {
        const { service, admin } = build();
        await service.createCoupons('d1', { code: 'save10' } as never, 'a');
        expect(admin.createCoupons.mock.calls[0]![1]).toEqual(['SAVE10']);
        const clash = build({ existingCodes: ['SAVE10'] });
        await expect(clash.service.createCoupons('d1', { code: 'save10' } as never, 'a'))
            .rejects.toMatchObject({ statusCode: 409, code: 'COUPON_CODE_TAKEN' });
    });

    it('generated codes are unique, use the prefix, and avoid look-alike characters', async () => {
        const { service, admin } = build();
        await service.createCoupons('d1', { generate: { count: 200, prefix: 'tee', length: 8 } } as never, 'a');
        const codes = admin.createCoupons.mock.calls[0]![1] as string[];
        expect(new Set(codes).size).toBe(200);
        expect(codes.every((c) => /^TEE-[A-HJ-NP-Z2-9]{8}$/.test(c))).toBe(true);
    });

    it('a pasted list is de-duplicated', async () => {
        const { service, admin } = build();
        await service.createCoupons('d1', { codes: ['aaa111', 'AAA111', 'bbb222'] } as never, 'a');
        expect(admin.createCoupons.mock.calls[0]![1]).toEqual(['AAA111', 'BBB222']);
    });

    it('market ids in a fixed discount are plain uuids', () => {
        expect(createDiscountSchema.safeParse({
            campaignKey: 'FLAT', name: 'Flat', type: 'FIXED_AMOUNT',
            markets: [{ marketId: MARKET, fixedMinor: 10000, currency: 'INR' }],
        }).success).toBe(true);
    });
});
