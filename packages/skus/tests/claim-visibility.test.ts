import { describe, expect, it, jest } from '@jest/globals';
import { findRoleDefinition } from '@hitbox/access-control';
import { ClaimedStatus, TagLifecycleState } from '@hitbox/database';
import { isClaimBlind } from '@hitbox/shared';
import { SkuService } from '../src/service/sku.service';
import { buildSkuAccess } from '../src/domain/sku-access';
import type { SkuAccess, SkuPrincipal } from '../src/domain/sku-access';
import { assertFieldsWritable, planSkuUpdate } from '../src/domain/sku-update';
import { listSkusQuerySchema } from '../src/dto/sku.dto';

/**
 * Artists must not learn whether their units are claimed
 * (docs/finance/artist-payouts-and-claim-visibility.md, section 3). The
 * principals are built from the seeded role catalog so a change to the ARTIST
 * grants fails here.
 */

const ORG = 'org-1';

function principalFor(roleName: string, organizationId: string | null = ORG): SkuPrincipal {
    const role = findRoleDefinition(roleName);
    if (!role) throw new Error(`Unknown role ${roleName}`);
    return {
        userId: 'user-1',
        permissions: [...role.permissions],
        roles: [{ roleId: `role-${roleName}`, roleName, organizationId }],
    };
}

const ARTIST = principalFor('ARTIST');
const BRAND_ADMIN = principalFor('BRAND_ADMIN');
const SYSTEM_ADMIN = principalFor('HITBOX_SYSTEM_ADMIN', null);

describe('isClaimBlind (@hitbox/shared)', () => {
    it('is true for the ARTIST role', () => {
        expect(isClaimBlind(ARTIST.permissions, 'collectible-instance')).toBe(true);
        expect(isClaimBlind(ARTIST.permissions)).toBe(true);
    });

    it('is false for a brand admin, who holds no :own artist grant', () => {
        expect(isClaimBlind(BRAND_ADMIN.permissions, 'collectible-instance')).toBe(false);
    });

    it('is false for anyone without an artist grant, including a buyer', () => {
        expect(isClaimBlind([], 'collectible-instance')).toBe(false);
        expect(isClaimBlind(principalFor('BUYER_COLLECTOR').permissions, 'collectible-instance')).toBe(false);
    });

    it('is false when the caller also holds a global grant on the resource read', () => {
        const keys = [...ARTIST.permissions, 'collectible-instance:read:global'];
        expect(isClaimBlind(keys, 'collectible-instance')).toBe(false);
        // ...but a global grant on another resource does not lift it.
        expect(isClaimBlind(keys, 'drop')).toBe(true);
    });

    it('treats an artist who is also a brand admin as an artist', () => {
        const keys = [...ARTIST.permissions, ...BRAND_ADMIN.permissions];
        expect(isClaimBlind(keys, 'collectible-instance')).toBe(true);
    });
});

describe('SkuAccess.claimVisible', () => {
    it('is false for an artist and true for a brand admin and staff', () => {
        expect(buildSkuAccess(ARTIST).claimVisible).toBe(false);
        expect(buildSkuAccess(BRAND_ADMIN).claimVisible).toBe(true);
        expect(buildSkuAccess(SYSTEM_ADMIN).claimVisible).toBe(true);
    });
});

const PRODUCT = {
    id: 'product-1',
    groupCode: '123456780042',
    name: 'Neon Drift',
    organizationId: ORG,
    status: 'ACTIVE',
    totalSupply: 500,
};

const unit = (overrides: Record<string, unknown> = {}) => ({
    id: '00000000-0000-4000-8000-000000000001',
    skuCode: '123456780042-000001',
    serialNumber: 1,
    productId: 'product-1',
    variantId: null,
    claimedStatus: ClaimedStatus.CLAIMED,
    ownerId: 'owner-1',
    owner: { email: 'buyer@example.com', handle: 'buyer' },
    tagId: '04A39B2C5D6E80',
    tagLifecycleState: TagLifecycleState.ACTIVE,
    currentNfcTagId: null,
    currentNfcTag: null,
    provisioningBatchId: null,
    vendorId: null,
    vendorAuthenticatedAt: null,
    claimTokenIssuedAt: null,
    claimTokenUsedAt: null,
    resaleBlocked: false,
    resaleBlockedReason: null,
    tamperStatus: null,
    lastTapCounter: 0,
    isActive: true,
    archivedAt: null,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-01T00:00:00Z'),
    drop: { ...PRODUCT },
    skuHistories: [],
    skuClaims: [{ claimedAt: new Date('2026-02-01T00:00:00Z') }],
    orders: [],
    inventoryReservations: [],
    _count: { skuClaims: 1, blockchainLedgers: 1 },
    ...overrides,
});

function build() {
    const skus = {
        findProduct: jest.fn(async () => PRODUCT),
        list: jest.fn(async () => ({ total: 1, items: [unit()] })),
        findDetail: jest.fn(async () => unit()),
        summary: jest.fn(async () => ({
            total: 3,
            byClaimedStatus: { CLAIMED: 1, UNCLAIMED: 2 },
            byTagLifecycleState: { ACTIVE: 3 },
            tagged: 3,
        })),
    };
    const deps = {
        skus,
        eventBus: { publish: jest.fn(async () => undefined), subscribe: jest.fn() },
        audit: { record: jest.fn(async () => undefined) },
        logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return { service: new SkuService(deps as any), skus };
}

const query = (raw: Record<string, string> = {}) => listSkusQuerySchema.parse(raw);

describe('SKU responses for an artist', () => {
    const artist = buildSkuAccess(ARTIST);
    const staff = buildSkuAccess(SYSTEM_ADMIN);

    it('list items carry no claimedStatus', async () => {
        const { service } = build();
        const result = await service.listForProduct(artist, 'product-1', query());
        expect(result.data[0]).toBeDefined();
        expect(result.data[0]).not.toHaveProperty('claimedStatus');
        expect(result.data[0]).not.toHaveProperty('owner');
    });

    it('staff list items still carry claimedStatus', async () => {
        const { service } = build();
        const result = await service.listForProduct(staff, 'product-1', query());
        expect(result.data[0]?.claimedStatus).toBe(ClaimedStatus.CLAIMED);
    });

    it('detail carries no claimedStatus and no provenance', async () => {
        const { service } = build();
        const detail = await service.getDetail(artist, 'sku-1');
        expect(detail).not.toHaveProperty('claimedStatus');
        expect(detail).not.toHaveProperty('provenance');

        const full = await service.getDetail(staff, 'sku-1');
        expect(full.claimedStatus).toBe(ClaimedStatus.CLAIMED);
        expect(full.provenance?.claimCount).toBe(1);
    });

    it('summary drops byClaimedStatus but keeps total and remainingSupply', async () => {
        const { service } = build();
        const summary = await service.summary(artist, 'product-1');
        expect(summary).not.toHaveProperty('byClaimedStatus');
        expect(summary.total).toBe(3);
        expect(summary.remainingSupply).toBe(497);

        const full = await service.summary(staff, 'product-1');
        expect(full.byClaimedStatus).toEqual({ CLAIMED: 1, UNCLAIMED: 2 });
    });

    it.each([
        ['claimedStatus', 'CLAIMED'],
        ['hasOwner', 'true'],
    ])('refuses the %s filter with a 400 and never queries', async (key, value) => {
        const { service, skus } = build();
        await expect(
            service.listForProduct(artist, 'product-1', query({ [key]: value })),
        ).rejects.toMatchObject({ statusCode: 400, code: 'SKUS_FILTER_NOT_ALLOWED' });
        expect(skus.list).not.toHaveBeenCalled();
    });

    it('lets staff and brand admins keep both filters', async () => {
        const { service } = build();
        await expect(
            service.listForProduct(staff, 'product-1', query({ claimedStatus: 'CLAIMED', hasOwner: 'true' })),
        ).resolves.toBeDefined();
        await expect(
            service.listForProduct(buildSkuAccess(BRAND_ADMIN), 'product-1', query({ claimedStatus: 'CLAIMED' })),
        ).resolves.toBeDefined();
    });
});

describe('SKU edits for an artist', () => {
    const target = {
        id: 'sku-1',
        skuCode: '123456780042-000001',
        serialNumber: 1,
        productId: 'product-1',
        variantId: null,
        claimedStatus: ClaimedStatus.CLAIMED,
        ownerId: 'owner-1',
        tagId: null,
        tagLifecycleState: TagLifecycleState.UNPROVISIONED,
        vendorId: null,
        provisioningBatchId: null,
        vendorAuthenticatedAt: null,
        resaleBlocked: false,
        resaleBlockedReason: null,
        tamperStatus: null,
        isActive: true,
        archivedAt: null,
    };
    const now = new Date('2026-06-01T00:00:00Z');

    it('still refuses archiving a held unit, without naming its claim status', () => {
        const outcome = planSkuUpdate(target, { archived: true, reason: 'x' }, now, {
            claimVisible: false,
        });
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) {
            expect(outcome.problem).toBe('cannot be archived in its current state');
            expect(outcome.problem).not.toMatch(/CLAIMED|FLAGGED|TRANSFER/);
        }
    });

    it('keeps the detailed refusal for staff', () => {
        const outcome = planSkuUpdate(target, { archived: true, reason: 'x' }, now);
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.problem).toMatch(/is CLAIMED/);
    });

    it('refuses the flagged freeze, which reads and writes the claim state', () => {
        const access: SkuAccess = buildSkuAccess(ARTIST);
        expect(() => assertFieldsWritable({ flagged: true, reason: 'x' }, access)).toThrow(/flagged/);
        expect(() => assertFieldsWritable({ isActive: false }, access)).not.toThrow();
        expect(() =>
            assertFieldsWritable({ flagged: true, reason: 'x' }, buildSkuAccess(BRAND_ADMIN)),
        ).not.toThrow();
    });

    it('batch refusal messages carry no claim status', async () => {
        const skus = {
            findProduct: jest.fn(async () => PRODUCT),
            findBatchTargets: jest.fn(async () => [{ ...target, drop: { id: 'product-1', organizationId: ORG } }]),
            applyUpdates: jest.fn(async () => undefined),
        };
        const service = new SkuService({
            skus,
            eventBus: { publish: jest.fn(async () => undefined), subscribe: jest.fn() },
            audit: { record: jest.fn(async () => undefined) },
            logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any);
        const error = await service
            .batchUpdate({ access: buildSkuAccess(ARTIST), correlationId: 'c' }, 'product-1', {
                targets: { skuIds: ['sku-1'] },
                changes: { archived: true, reason: 'x' },
                dryRun: false,
            })
            .catch((e: unknown) => e as { statusCode: number; message: string; details?: unknown });
        expect(error).toMatchObject({ statusCode: 409 });
        expect((error as { message: string }).message).not.toMatch(/CLAIMED/);
        expect(skus.applyUpdates).not.toHaveBeenCalled();
    });
});
