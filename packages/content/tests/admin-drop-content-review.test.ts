import pino from 'pino';
import { AdminDropContentService } from '../src/service/admin-drop-content.service';
import { adminListDropContentQuerySchema } from '../src/controller/admin-drop-content.controller';

/**
 * HitBox staff reviewing what artists put on their drops — the files
 * themselves, with previews — and moderating a drop's content tier with the
 * same lock as a collection reward.
 */

const DROP = 'drop-1';
const TIER = 'tier-x';
const actor = { userId: 'admin-1', roleName: 'HITBOX_CONTENT_MANAGER' };
const NOW = new Date('2026-12-16T10:00:00Z');

function item(id: string, assetId: string, mimeType: string, fileName: string, position: number) {
    return {
        id, publicCode: null, assetId, position, title: null,
        asset: { fileName, mimeType, sizeBytes: 1000, archivedAt: null },
    };
}

function tierRow(over: Record<string, unknown> = {}) {
    return {
        id: TIER, publicCode: 'cbd1', name: 'Signed poster', description: 'Only for #001', productId: DROP,
        accessType: 'SKU_EXCLUSIVE', isActive: true, archivedAt: null as Date | null,
        createdAt: new Date('2026-12-01T00:00:00Z'), updatedAt: new Date('2026-12-02T00:00:00Z'),
        moderationLockedAt: null as Date | null, moderationReason: null as string | null, moderatedById: null as string | null,
        contentBundleItems: [
            item('i1', 'a1', 'video/mp4', 'signing.mp4', 0),
            item('i2', 'a2', 'image/png', 'poster.png', 1),
            item('i3', 'a3', 'audio/mpeg', 'note.mp3', 2),
        ],
        eligibleSerials: [{ serialNumber: 1 }],
        ...over,
    };
}

function build(start: Record<string, unknown> = {}) {
    let row = tierRow(start);
    const audit = { record: jest.fn(async () => { }) };
    const eventBus = { publish: jest.fn(async () => { }), subscribe: jest.fn() };
    const media = {
        createUpload: jest.fn(),
        inspect: jest.fn(),
        links: jest.fn(async (ids: string[]) => ids.map((assetId) => ({ assetId, url: `https://signed/${assetId}`, expiresIn: 3600 }))),
    };
    const drops = {
        findDrop: async (id: string) => (id === DROP
            ? { id: DROP, publicCode: 'drp1', name: 'Kaze Tee', totalSupply: 100, released: true, archived: false }
            : null),
        findForDrop: async (_d: string, b: string) => (b === TIER ? row : null),
        listForDrop: async () => [row],
        holderCounts: jest.fn(async () => new Map([[TIER, 1]])),
        openedCounts: jest.fn(async () => new Map([[TIER, 3]])),
        update: jest.fn(async (_id: string, data: Record<string, unknown>) => {
            row = { ...row, ...data } as typeof row;
            return row;
        }),
        dropOwner: async () => ({ artistId: 'artist-1', organizationId: 'org-1' }),
        adminList: jest.fn(async () => ({
            total: 1,
            items: [{
                ...row,
                drop: {
                    id: DROP, publicCode: 'drp1', name: 'Kaze Tee', status: 'PUBLISHED', totalSupply: 100,
                    artist: { id: 'artist-1', name: 'Kaze', slug: 'kaze' },
                },
            }],
        })),
    };
    const service = new AdminDropContentService({
        drops: drops as never,
        audit: audit as never,
        logger: pino({ level: 'silent' }),
        media: media as never,
        eventBus: eventBus as never,
        now: () => NOW,
    });
    return { service, drops, audit, eventBus, media, current: () => row };
}

describe('staff see what the artist put on a drop', () => {
    it('lists every tier with its files, file types, previews and counts', async () => {
        const { service } = build();
        const result = await service.tiers(DROP);

        expect(result.drop).toEqual({ id: DROP, publicCode: 'drp1', name: 'Kaze Tee', totalSupply: 100 });
        const [tier] = result.tiers;
        expect(tier).toMatchObject({
            bundleId: TIER,
            name: 'Signed poster',
            description: 'Only for #001',
            tier: 'EXCLUSIVE',
            status: 'ON',
            removed: false,
            serialNumbers: [1],
            itemCounts: { VIDEO: 1, AUDIO: 1, GIF: 0, IMAGE: 1 },
            itemTotal: 3,
            holders: 1,
            openedBy: 3,
            moderation: { locked: false, reason: null, lockedAt: null, byId: null },
            auditTrail: { resourceType: 'ContentBundle', resourceId: TIER },
        });
        expect(tier!.items.map((i) => [i.kind, i.fileName, i.mimeType, i.url])).toEqual([
            ['VIDEO', 'signing.mp4', 'video/mp4', 'https://signed/a1'],
            ['IMAGE', 'poster.png', 'image/png', 'https://signed/a2'],
            ['AUDIO', 'note.mp3', 'audio/mpeg', 'https://signed/a3'],
        ]);
    });

    it('returns one tier, removed ones included', async () => {
        const { service } = build({ archivedAt: new Date('2026-12-03T00:00:00Z') });
        const tier = await service.tier(DROP, TIER);
        expect(tier.status).toBe('REMOVED');
        expect(tier.items).toHaveLength(3);
    });

    it('404s a tier that is not on this drop', async () => {
        const { service } = build();
        await expect(service.tier(DROP, 'other')).rejects.toMatchObject({ code: 'DROP_CONTENT_NOT_FOUND' });
        await expect(service.tier('drop-x', TIER)).rejects.toMatchObject({ code: 'DROP_CONTENT_DROP_NOT_FOUND' });
    });

    it('lists drop content across every drop, with drop and artist', async () => {
        const { service, drops } = build();
        const page = await service.list({ status: 'ON', tier: 'EXCLUSIVE', q: 'kaze', page: 2, limit: 10 });

        expect(drops.adminList).toHaveBeenCalledWith(expect.objectContaining({
            status: 'ON', tier: 'EXCLUSIVE', q: 'kaze', skip: 10, take: 10,
        }));
        expect(page).toMatchObject({ page: 2, limit: 10, total: 1 });
        expect(page.items[0]).toMatchObject({
            bundleId: TIER,
            tier: 'EXCLUSIVE',
            status: 'ON',
            itemCounts: { VIDEO: 1, AUDIO: 1, GIF: 0, IMAGE: 1 },
            drop: { id: DROP, name: 'Kaze Tee', status: 'PUBLISHED' },
            artist: { id: 'artist-1', name: 'Kaze' },
        });
        // The list carries no links; staff open the tier to preview files.
        expect(page.items[0]).not.toHaveProperty('items');
    });

    it('skips a bundle with no drop instead of failing the page', async () => {
        const { service, drops } = build();
        drops.adminList.mockResolvedValueOnce({
            total: 1,
            items: [{ ...tierRow({ accessType: 'OWNER_ONLY', productId: null }), drop: null } as never],
        });
        const page = await service.list({ page: 1, limit: 20 });
        expect(page.items).toEqual([]);
    });

    it('validates the list query', () => {
        expect(adminListDropContentQuerySchema.parse({ tier: 'REGULAR', status: 'LOCKED' })).toMatchObject({
            tier: 'REGULAR', status: 'LOCKED', page: 1, limit: 20,
        });
        expect(() => adminListDropContentQuerySchema.parse({ tier: 'GOLD' })).toThrow();
        expect(() => adminListDropContentQuerySchema.parse({ unknown: 'x' })).toThrow();
    });
});

describe('staff moderate a drop content tier', () => {
    it('switch-off: turns it off, locks it with the reason, audits and publishes', async () => {
        const { service, drops, audit, eventBus } = build();
        const view = await service.moderate(actor, DROP, TIER, 'switch-off', 'Copyrighted track');

        expect(drops.update).toHaveBeenCalledWith(TIER, {
            isActive: false,
            moderationLockedAt: NOW,
            moderationReason: 'Copyrighted track',
            moderatedById: 'admin-1',
        }, undefined, NOW);
        expect(view.status).toBe('OFF');
        expect(view.moderation).toEqual({
            locked: true, reason: 'Copyrighted track', lockedAt: NOW.toISOString(), byId: 'admin-1',
        });
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
            eventType: 'content.drop-content.switch-off',
            actor: { type: 'HITBOX_ADMIN', id: 'admin-1', roleSnapshot: 'HITBOX_CONTENT_MANAGER' },
            organizationId: 'org-1',
            resource: { type: 'ContentBundle', id: TIER },
            metadata: expect.objectContaining({ action: 'switch-off', dropId: DROP, artistId: 'artist-1', tier: 'EXCLUSIVE', reason: 'Copyrighted track' }),
        }));
        expect(eventBus.publish).toHaveBeenCalledWith('content.drop-content.moderated', expect.objectContaining({
            bundleId: TIER, dropId: DROP, action: 'switch-off', reason: 'Copyrighted track',
        }));
    });

    it('switch-on lifts a HitBox switch-off', async () => {
        const { service, drops } = build({ isActive: false, moderationLockedAt: NOW, moderationReason: 'x', moderatedById: 'admin-1' });
        const view = await service.moderate(actor, DROP, TIER, 'switch-on', undefined);
        expect(drops.update).toHaveBeenCalledWith(TIER, expect.objectContaining({
            isActive: true, moderationLockedAt: null, moderationReason: null,
        }), undefined, NOW);
        expect(view.status).toBe('ON');
        expect(view.moderation.locked).toBe(false);
    });

    it('will not switch on what the artist paused themselves', async () => {
        const { service, drops } = build({ isActive: false });
        await expect(service.moderate(actor, DROP, TIER, 'switch-on', undefined)).rejects.toMatchObject({
            code: 'CONTENT_REWARD_NOT_MODERATED',
        });
        expect(drops.update).not.toHaveBeenCalled();
    });

    it('remove locks it; restore lifts the lock', async () => {
        const { service, current } = build();
        const removed = await service.moderate(actor, DROP, TIER, 'remove', 'Not the artist\'s work');
        expect(removed.status).toBe('REMOVED');
        expect(current().moderationLockedAt).toEqual(NOW);

        const restored = await service.moderate(actor, DROP, TIER, 'restore', undefined);
        expect(restored.status).toBe('ON');
        expect(restored.moderation.locked).toBe(false);
    });

    it('will not restore what the artist removed themselves', async () => {
        const { service } = build({ archivedAt: NOW });
        await expect(service.moderate(actor, DROP, TIER, 'restore', undefined)).rejects.toMatchObject({
            code: 'CONTENT_REWARD_NOT_MODERATED',
        });
    });

    it('refuses no-op and out-of-order actions, writing nothing', async () => {
        const off = build({ isActive: false });
        await expect(off.service.moderate(actor, DROP, TIER, 'switch-off', 'r')).rejects.toMatchObject({ code: 'CONTENT_REWARD_STATE_UNCHANGED' });

        const removed = build({ archivedAt: NOW });
        await expect(removed.service.moderate(actor, DROP, TIER, 'switch-off', 'r')).rejects.toMatchObject({ code: 'DROP_CONTENT_ARCHIVED' });
        await expect(removed.service.moderate(actor, DROP, TIER, 'remove', 'r')).rejects.toMatchObject({ code: 'CONTENT_REWARD_STATE_UNCHANGED' });

        const live = build();
        await expect(live.service.moderate(actor, DROP, TIER, 'restore', undefined)).rejects.toMatchObject({ code: 'DROP_CONTENT_NOT_ARCHIVED' });

        for (const b of [off, removed, live]) expect(b.drops.update).not.toHaveBeenCalled();
    });

    it('moderates the regular tier too', async () => {
        const { service, audit } = build({ accessType: 'OWNER_ONLY', eligibleSerials: [] });
        const view = await service.moderate(actor, DROP, TIER, 'switch-off', 'Explicit');
        expect(view.tier).toBe('REGULAR');
        expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
            metadata: expect.objectContaining({ tier: 'REGULAR' }),
        }));
    });
});
