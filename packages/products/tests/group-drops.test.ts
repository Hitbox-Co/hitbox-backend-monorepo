import { AppError } from '@hitbox/shared';
import { PRODUCTS_ERROR_CODES } from '../src/constants/products.constant';
import { createGroupDropSchema, replaceGroupPartsSchema } from '../src/dto/product.dto';
import { ProductService } from '../src/service/product.service';

/**
 * Boxes (group drops): admin-made drops whose contents are other drops.
 * docs/products/group-drops.md.
 */

const TEE = '11111111-1111-4111-8111-111111111111';
const KEY = '22222222-2222-4222-8222-222222222222';
const OTHER_ORG_CAP = '33333333-3333-4333-8333-333333333333';
const A_BOX = '44444444-4444-4444-8444-444444444444';
const OLD = '55555555-5555-4555-8555-555555555555';

const candidates: Record<string, object> = {
    [TEE]: { id: TEE, name: 'Tee', kind: 'SINGLE', isActive: true, archivedAt: null, organizationId: 'org1', artistId: 'kaze', skuCount: 10 },
    [KEY]: { id: KEY, name: 'Key-chain', kind: 'SINGLE', isActive: true, archivedAt: null, organizationId: 'org1', artistId: 'kaze', skuCount: 0 },
    [OTHER_ORG_CAP]: { id: OTHER_ORG_CAP, name: 'Cap', kind: 'SINGLE', isActive: true, archivedAt: null, organizationId: 'org2', artistId: 'lumen', skuCount: 5 },
    [A_BOX]: { id: A_BOX, name: 'Box', kind: 'GROUP', isActive: true, archivedAt: null, organizationId: 'org1', artistId: 'kaze', skuCount: 0 },
    [OLD]: { id: OLD, name: 'Old', kind: 'SINGLE', isActive: false, archivedAt: new Date(), organizationId: 'org1', artistId: 'kaze', skuCount: 3 },
};

/** A drop row as the repository returns it, with the relations toResponse reads. */
function dropRow(over: Record<string, unknown> = {}) {
    const now = new Date('2026-12-17T00:00:00Z');
    return {
        id: 'box1', groupCode: '123456780000', name: 'Starter box', description: null, vertical: null,
        category: null, rarity: null, status: 'DRAFT', complianceStatus: 'PENDING', totalSupply: 50,
        purchaseLimit: null, rewardPoints: 0, releaseStart: null, releaseEnd: null, publishedAt: null,
        isAgeSpecific: false, minimumAge: null, oddsDisclosureRef: null, isActive: true, archivedAt: null,
        createdAt: now, updatedAt: now, collectionId: null, artistId: 'kaze', organizationId: 'org1',
        artist: null, collection: null, dropImages: [], dropPrices: [], dropType: null, dropVariants: [],
        kind: 'GROUP',
        groupItems: [
            {
                quantity: 1, position: 1,
                child: {
                    id: TEE, name: 'Tee', status: 'ACTIVE', isActive: true, archivedAt: null, dropImages: [],
                    dropType: { code: 'T_SHIRT', name: 'T-shirt', variantMode: 'REQUIRED' },
                    dropVariants: [{ id: 'vM', label: 'M', variantCode: 'X-M', options: [] }],
                },
            },
            {
                quantity: 1, position: 2,
                child: {
                    id: KEY, name: 'Key-chain', status: 'ACTIVE', isActive: true, archivedAt: null, dropImages: [],
                    dropType: null, dropVariants: [],
                },
            },
        ],
        ...over,
    };
}

function build(current: Record<string, unknown> = {}) {
    const products = {
        findById: jest.fn(async () => dropRow(current)),
        findPartCandidates: jest.fn(async (ids: string[]) => ids.map((id) => candidates[id]).filter(Boolean)),
        replaceGroupItems: jest.fn(async () => dropRow(current)),
        writeGroupItems: jest.fn(async () => undefined),
        update: jest.fn(async () => dropRow(current)),
        countActivePrices: jest.fn(async () => 1),
        publish: jest.fn(async () => dropRow({ ...current, status: 'ACTIVE' })),
    };
    const eventBus = { publish: jest.fn(async () => undefined), subscribe: jest.fn() };
    const releaseGate = {
        describeLatest: jest.fn(async () => ({ cleared: true, approvalId: 'a1', version: 1, status: 'APPROVED', authority: 'OWNER', reason: null })),
        requiresApproval: jest.fn(() => true),
    };
    const service = new ProductService({
        products, eventBus, releaseGate, logger: { info: jest.fn(), warn: jest.fn() },
    } as never);
    return { service, products, eventBus };
}

async function codeOf(promise: Promise<unknown>): Promise<string> {
    try {
        await promise;
    } catch (error) {
        if (error instanceof AppError) return error.code;
        throw error;
    }
    return 'NO_ERROR';
}

const baseBox = { name: 'Starter box', totalSupply: 50, prices: [{ marketCode: 'IN', amount: '999.00' }] };

describe('the box body', () => {
    it('takes parts and refuses what a box does not have of its own', () => {
        expect(createGroupDropSchema.safeParse({ ...baseBox, parts: [{ dropId: TEE }, { dropId: KEY }] }).success).toBe(true);
        for (const extra of [{ skus: { count: 1 } }, { organizationId: TEE }, { artistId: TEE }, { dropType: 'T_SHIRT' }]) {
            expect(createGroupDropSchema.safeParse({ ...baseBox, ...extra, parts: [{ dropId: TEE }, { dropId: KEY }] }).success).toBe(false);
        }
    });

    it('a box holds at least two units, and names each drop once', () => {
        expect(replaceGroupPartsSchema.safeParse({ parts: [{ dropId: TEE }] }).success).toBe(false);
        expect(replaceGroupPartsSchema.safeParse({ parts: [{ dropId: TEE, quantity: 2 }] }).success).toBe(true);
        expect(replaceGroupPartsSchema.safeParse({ parts: [{ dropId: TEE }, { dropId: TEE }] }).success).toBe(false);
    });
});

describe('creating a box', () => {
    it('takes its organization and artist from the parts and goes through create as GROUP', async () => {
        const { service, products } = build();
        const create = jest.spyOn(service, 'create').mockResolvedValue({} as never);
        await service.createGroup({ ...baseBox, parts: [{ dropId: TEE, quantity: 1 }, { dropId: KEY, quantity: 1 }] } as never);

        const [dto, options] = create.mock.calls[0]!;
        expect(dto).toMatchObject({ organizationId: 'org1', artistId: 'kaze' });
        expect(options).toMatchObject({ kind: 'GROUP' });
        await options!.afterCreate!({} as never, { id: 'box1' });
        expect(products.writeGroupItems).toHaveBeenCalledWith({}, 'box1', expect.any(Array), expect.any(Date));
    });

    it('refuses parts from two organizations', async () => {
        const { service } = build();
        expect(await codeOf(service.createGroup({ ...baseBox, parts: [{ dropId: TEE, quantity: 1 }, { dropId: OTHER_ORG_CAP, quantity: 1 }] } as never)))
            .toBe(PRODUCTS_ERROR_CODES.GROUP_MIXED_ORGANIZATIONS);
    });

    it('refuses a box, an archived drop, or an unknown drop as a part', async () => {
        const { service } = build();
        for (const bad of [A_BOX, OLD, '99999999-9999-4999-8999-999999999999']) {
            expect(await codeOf(service.createGroup({ ...baseBox, parts: [{ dropId: TEE, quantity: 1 }, { dropId: bad, quantity: 1 }] } as never)))
                .toBe(PRODUCTS_ERROR_CODES.GROUP_PART_INVALID);
        }
    });
});

describe('a box after creation', () => {
    it('lists its parts with the variants a buyer picks from', async () => {
        const { service } = build();
        const parts = await service.listParts('box1');
        expect(parts.map((p) => [p.name, p.quantity, p.variants.map((v) => v.label)])).toEqual([
            ['Tee', 1, ['M']],
            ['Key-chain', 1, []],
        ]);
    });

    it('its parts change only while DRAFT or REJECTED', async () => {
        const live = build({ status: 'ACTIVE' });
        expect(await codeOf(live.service.replaceParts('box1', { parts: [{ dropId: TEE, quantity: 2 }] })))
            .toBe(PRODUCTS_ERROR_CODES.GROUP_PARTS_LOCKED);

        const draft = build();
        await draft.service.replaceParts('box1', { parts: [{ dropId: TEE, quantity: 2 }] });
        expect(draft.products.replaceGroupItems).toHaveBeenCalledWith(
            expect.objectContaining({ groupId: 'box1', organizationId: 'org1', artistId: 'kaze' }),
        );
    });

    it('its owner cannot be edited directly', async () => {
        const { service, products } = build();
        expect(await codeOf(service.update('box1', { organizationId: TEE } as never))).toBe(PRODUCTS_ERROR_CODES.NOT_FOR_GROUP);
        expect(products.update).not.toHaveBeenCalled();
    });

    it('a part-only action on a normal drop is refused', async () => {
        const { service } = build({ kind: 'SINGLE', groupItems: [] });
        expect(await codeOf(service.listParts('box1'))).toBe(PRODUCTS_ERROR_CODES.NOT_A_GROUP);
    });
});

describe('publishing a box', () => {
    const publish = (service: ProductService) =>
        service.publish({ id: 'box1', dto: { target: 'ACTIVE' } as never, actorId: 'admin', correlationId: 'c1' });

    it('needs every part to have units minted', async () => {
        const { service } = build({ status: 'APPROVED' }); // KEY has no units
        expect(await codeOf(publish(service))).toBe(PRODUCTS_ERROR_CODES.PUBLISH_BLOCKED);
    });

    it('needs parts at all', async () => {
        const { service } = build({ status: 'APPROVED', groupItems: [] });
        expect(await codeOf(publish(service))).toBe(PRODUCTS_ERROR_CODES.PUBLISH_BLOCKED);
    });

    it('goes live when its parts are live and stocked', async () => {
        const { service, products } = build({ status: 'APPROVED' });
        products.findPartCandidates.mockImplementation(async (ids: string[]) =>
            ids.map((id) => ({ ...(candidates[id] as object), skuCount: 5 })));
        await publish(service);
        expect(products.publish).toHaveBeenCalled();
    });
});
