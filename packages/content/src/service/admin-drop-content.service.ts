import { randomUUID } from 'node:crypto';
import type { Logger } from 'pino';
import { AppError } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import {
    CONTENT_AUDIT_EVENTS,
    CONTENT_ERROR_CODES,
    DROP_CONTENT_ERROR_CODES,
    DROP_CONTENT_EVENTS,
    MAX_SERIALS_PER_TIER,
} from '../constants/content.constant';
import type { DropContentTier } from '../constants/content.constant';
import type { IContentAuditRecorder } from '../domain/content-audit.port';
import type { IRewardMedia } from '../domain/reward-media.port';
import type { ItemCounts, RewardItemView } from '../dto/reward.views';
import type { AdminRewardStatus } from '../repository/content.repository';
import { serialsOf, tierOf } from '../repository/drop-content.repository';
import type {
    AdminDropContentRow,
    AdminUnitRow,
    DropContentRepository,
    DropContentRow,
    LockedUnit,
} from '../repository/drop-content.repository';
import { itemCounts, itemViews } from './reward-mapping';
import type { ModerationAction } from './admin-reward.service';

interface AdminDropContentServiceDeps {
    drops: DropContentRepository;
    audit: IContentAuditRecorder;
    logger: Logger;
    /** Signed preview links for staff review. Without it, `url` is null. */
    media?: IRewardMedia | undefined;
    eventBus?: IEventBus | undefined;
    now?: () => Date;
}

type TierStatus = 'ON' | 'OFF' | 'REMOVED';

/** One drop content tier as HitBox staff see it: the files themselves included. */
export interface AdminDropTierView {
    bundleId: string;
    publicCode: string | null;
    name: string;
    description: string | null;
    tier: DropContentTier;
    status: TierStatus;
    isActive: boolean;
    removed: boolean;
    archivedAt: string | null;
    /** EXCLUSIVE: the units that open it. REGULAR: always []. */
    serialNumbers: number[];
    /** Every file, with a signed preview `url` (valid `expiresIn` seconds). */
    items: RewardItemView[];
    itemCounts: ItemCounts;
    itemTotal: number;
    /** Buyers who own (claimed) a unit that opens it right now. Staff only. */
    holders: number;
    /** Buyers who have opened it at least once. */
    openedBy: number;
    moderation: { locked: boolean; reason: string | null; lockedAt: string | null; byId: string | null };
    createdAt: string;
    updatedAt: string;
    /** Pass to GET /admin/audit/events for the full history. */
    auditTrail: { resourceType: 'ContentBundle'; resourceId: string };
}

/** One row of the staff list across every drop. No links: open the tier for previews. */
export interface AdminDropContentListRow {
    bundleId: string;
    publicCode: string | null;
    name: string;
    tier: DropContentTier;
    status: TierStatus;
    serialNumbers: number[];
    itemCounts: ItemCounts;
    itemTotal: number;
    moderation: AdminDropTierView['moderation'];
    drop: { id: string; publicCode: string | null; name: string; status: string; totalSupply: number };
    artist: { id: string; name: string; slug: string } | null;
    createdAt: string;
    updatedAt: string;
}

const MODERATION_AUDIT_EVENT: Record<ModerationAction, string> = {
    'switch-off': CONTENT_AUDIT_EVENTS.DROP_CONTENT_SWITCH_OFF,
    'switch-on': CONTENT_AUDIT_EVENTS.DROP_CONTENT_SWITCH_ON,
    remove: CONTENT_AUDIT_EVENTS.DROP_CONTENT_REMOVE,
    restore: CONTENT_AUDIT_EVENTS.DROP_CONTENT_RESTORE,
};

export interface AdminActor {
    userId: string;
    roleName: string | null;
}

export interface AdminDropUnitView {
    skuId: string;
    publicCode: string | null;
    skuCode: string;
    serialNumber: number;
    variantId: string | null;
    variant: { variantCode: string; label: string } | null;
    claimedStatus: string;
    owned: boolean;
    /**
     * False once the unit is claimed or has an owner: its exclusivity is
     * then settled and can't be changed from here.
     */
    selectable: boolean;
    /** The exclusive tiers this unit opens, by its serial number. */
    exclusiveTiers: { bundleId: string; name: string }[];
}

export interface ExclusiveUnitsResult {
    bundleId: string;
    name: string;
    /** The tier's full serial list after the change. */
    serialNumbers: number[];
    /** How many serials were actually added or removed (already-listed ones are skipped). */
    changed: number;
}

/**
 * HitBox staff choosing **which specific SKUs** open a drop's exclusive
 * content — "out of 100 units, #042 is the one with the exclusive video".
 *
 * ## The one rule: only while the unit is unclaimed
 *
 * A unit's exclusivity is part of what its buyer gets. Once a unit is claimed
 * (or has an owner at all — sold, awaiting its tap), adding it would hand an
 * owner content nobody sold them, and removing it would take away something
 * they may have bought it for. So a unit can be put on, or taken off, an
 * exclusive tier only while it is UNCLAIMED with no owner — checked on the
 * locked row inside the write, so a claim racing the change cannot slip
 * between the check and the write.
 *
 * Tiers are still created and filled by the artist (artist drop-content API);
 * this surface edits an existing EXCLUSIVE tier's unit list, unit by unit.
 * The tier stores serial numbers, so selecting a SKU adds its serial.
 */
export class AdminDropContentService {
    constructor(private readonly deps: AdminDropContentServiceDeps) { }

    private now(): Date {
        return this.deps.now?.() ?? new Date();
    }

    // ── Monitoring ──────────────────────────────────────────────────────────

    /**
     * Every drop's content across the platform — what artists are putting on
     * their drops, with the mix of file types. Newest change first.
     */
    async list(query: {
        artistId?: string | undefined;
        dropId?: string | undefined;
        tier?: DropContentTier | undefined;
        status?: AdminRewardStatus | undefined;
        q?: string | undefined;
        page: number;
        limit: number;
    }): Promise<{ page: number; limit: number; total: number; items: AdminDropContentListRow[] }> {
        const { total, items } = await this.deps.drops.adminList({
            artistId: query.artistId,
            dropId: query.dropId,
            tier: query.tier,
            status: query.status,
            q: query.q,
            skip: (query.page - 1) * query.limit,
            take: query.limit,
        });
        return { page: query.page, limit: query.limit, total, items: items.flatMap(listRow) };
    }

    /**
     * The drop's content tiers, each with its files (signed previews), counts
     * and moderation state — what staff review, and where they pick which
     * tier's units to change.
     */
    async tiers(dropId: string): Promise<{
        drop: { id: string; publicCode: string | null; name: string; totalSupply: number };
        tiers: AdminDropTierView[];
    }> {
        const drop = await this.requireDrop(dropId);
        const rows = await this.deps.drops.listForDrop(dropId);
        return {
            drop: { id: drop.id, publicCode: drop.publicCode, name: drop.name, totalSupply: drop.totalSupply },
            tiers: await this.views(dropId, rows),
        };
    }

    /** One tier, removed ones included. */
    async tier(dropId: string, bundleId: string): Promise<AdminDropTierView> {
        await this.requireDrop(dropId);
        const [view] = await this.views(dropId, [await this.requireTier(dropId, bundleId)]);
        return view!;
    }

    // ── Moderation ──────────────────────────────────────────────────────────

    /**
     * Same lock as collection rewards (AdminRewardService.moderate): a HitBox
     * switch-off or removal sets `moderationLockedAt`, and while it stands the
     * artist can't switch the tier back on or restore it (409
     * CONTENT_REWARD_MODERATION_LOCKED, enforced in DropContentService). Staff
     * only undo what staff did. Access is decided live from `isActive` and
     * `archivedAt`, so buyers lose and regain it at once; nothing is deleted.
     */
    async moderate(
        actor: AdminActor,
        dropId: string,
        bundleId: string,
        action: ModerationAction,
        reason: string | undefined,
    ): Promise<AdminDropTierView> {
        await this.requireDrop(dropId);
        const before = await this.requireTier(dropId, bundleId);
        const now = this.now();
        const lock = { moderationLockedAt: now, moderationReason: reason ?? null, moderatedById: actor.userId };
        const lift = { moderationLockedAt: null, moderationReason: null, moderatedById: actor.userId };
        let data: Parameters<DropContentRepository['update']>[1];

        switch (action) {
            case 'switch-off':
                if (before.archivedAt) throw conflict('This content is removed. Restore it to change whether it is on.', DROP_CONTENT_ERROR_CODES.ARCHIVED);
                if (!before.isActive) throw conflict('This content is already off.', CONTENT_ERROR_CODES.STATE_UNCHANGED);
                data = { isActive: false, ...lock };
                break;
            case 'switch-on':
                if (before.archivedAt) throw conflict('This content is removed. Restore it first.', DROP_CONTENT_ERROR_CODES.ARCHIVED);
                if (before.isActive) throw conflict('This content is already on.', CONTENT_ERROR_CODES.STATE_UNCHANGED);
                if (before.moderationLockedAt == null) throw notModerated('paused');
                data = { isActive: true, ...lift };
                break;
            case 'remove':
                if (before.archivedAt) throw conflict('This content is already removed.', CONTENT_ERROR_CODES.STATE_UNCHANGED);
                data = { archivedAt: now, ...lock };
                break;
            case 'restore':
                if (!before.archivedAt) throw conflict('This content is not removed.', DROP_CONTENT_ERROR_CODES.NOT_ARCHIVED);
                if (before.moderationLockedAt == null) throw notModerated('removed');
                // Lifts the lock entirely: if HitBox had also switched it off,
                // it comes back off, and the artist may switch it on.
                data = { archivedAt: null, ...lift };
                break;
        }

        const after = await this.deps.drops.update(bundleId, data, undefined, now);
        const owner = await this.deps.drops.dropOwner(dropId);

        await this.deps.audit.record({
            eventType: MODERATION_AUDIT_EVENT[action],
            actor: { type: 'HITBOX_ADMIN', id: actor.userId, roleSnapshot: actor.roleName },
            result: 'SUCCESS',
            organizationId: owner.organizationId,
            resource: { type: 'ContentBundle', id: bundleId },
            beforeState: moderationSnapshot(before),
            afterState: moderationSnapshot(after),
            correlationId: randomUUID(),
            metadata: {
                action,
                dropId,
                artistId: owner.artistId,
                tier: tierOf(before),
                ...(reason ? { reason } : {}),
            },
        });
        await this.deps.eventBus?.publish(DROP_CONTENT_EVENTS.MODERATED, {
            bundleId,
            dropId,
            artistId: owner.artistId,
            tier: tierOf(before),
            action,
            reason: reason ?? null,
            actorId: actor.userId,
        });
        this.deps.logger.info({ dropId, bundleId, action, actorId: actor.userId }, 'drop content moderated');

        const [view] = await this.views(dropId, [after]);
        return view!;
    }

    /** The drop's minted units: claim state, and which exclusive tiers each opens. */
    async units(
        dropId: string,
        query: {
            claimed?: boolean | undefined;
            variantId?: string | undefined;
            serialFrom?: number | undefined;
            serialTo?: number | undefined;
            page: number;
            limit: number;
        },
    ): Promise<{
        data: AdminDropUnitView[];
        meta: { page: number; limit: number; total: number; totalPages: number };
    }> {
        await this.requireDrop(dropId);
        const [{ total, items }, rows] = await Promise.all([
            this.deps.drops.listDropUnits(dropId, query),
            this.deps.drops.listForDrop(dropId),
        ]);
        const exclusive = rows.filter((row) => tierOf(row) === 'EXCLUSIVE' && row.archivedAt === null);
        return {
            data: items.map((unit) => toUnitView(unit, exclusive)),
            meta: {
                page: query.page,
                limit: query.limit,
                total,
                totalPages: Math.ceil(total / query.limit),
            },
        };
    }

    /** Puts specific unclaimed SKUs on an exclusive tier. Idempotent per unit. */
    addUnits(actor: AdminActor, dropId: string, bundleId: string, skuIds: string[]): Promise<ExclusiveUnitsResult> {
        return this.change(actor, dropId, bundleId, skuIds, 'add');
    }

    /** Takes specific unclaimed SKUs off an exclusive tier. Idempotent per unit. */
    removeUnits(actor: AdminActor, dropId: string, bundleId: string, skuIds: string[]): Promise<ExclusiveUnitsResult> {
        return this.change(actor, dropId, bundleId, skuIds, 'remove');
    }

    private async change(
        actor: AdminActor,
        dropId: string,
        bundleId: string,
        skuIds: string[],
        mode: 'add' | 'remove',
    ): Promise<ExclusiveUnitsResult> {
        await this.requireDrop(dropId);
        const before = await this.requireExclusiveTier(dropId, bundleId);
        const ids = [...new Set(skuIds)];

        const { changed, serials } = await this.deps.drops.changeExclusiveUnits({
            bundleId,
            dropId,
            skuIds: ids,
            mode,
            check: (units) => {
                assertUnitsSelectable(units, ids, dropId);
                if (mode === 'add') {
                    const next = new Set([...serialsOf(before), ...units.map((u) => u.serialNumber)]);
                    if (next.size > MAX_SERIALS_PER_TIER) {
                        throw AppError.badRequest(
                            `An exclusive tier can list at most ${MAX_SERIALS_PER_TIER} units.`,
                            DROP_CONTENT_ERROR_CODES.SERIALS_INVALID,
                        );
                    }
                } else {
                    // An exclusive tier always names at least one unit — the
                    // artist's own rule for the tier. Removing the last one is
                    // a removal of the tier, which is the artist's (or the
                    // moderation) call, not a unit edit.
                    const remaining = serialsOf(before).filter(
                        (n) => !units.some((u) => u.serialNumber === n),
                    );
                    if (remaining.length === 0) {
                        throw AppError.badRequest(
                            'That would leave the exclusive tier with no units. Keep at least one, ' +
                            'or switch the tier off instead.',
                            DROP_CONTENT_ERROR_CODES.SERIALS_INVALID,
                        );
                    }
                }
            },
        });

        const after = await this.requireExclusiveTier(dropId, bundleId);
        await this.deps.audit.record({
            eventType: mode === 'add'
                ? CONTENT_AUDIT_EVENTS.EXCLUSIVE_UNITS_ADD
                : CONTENT_AUDIT_EVENTS.EXCLUSIVE_UNITS_REMOVE,
            actor: { type: 'HITBOX_ADMIN', id: actor.userId, roleSnapshot: actor.roleName },
            result: 'SUCCESS',
            resource: { type: 'ContentBundle', id: bundleId },
            beforeState: { serialNumbers: serialsOf(before) },
            afterState: { serialNumbers: serialsOf(after) },
            correlationId: randomUUID(),
            metadata: { dropId, skuIds: ids, serialNumbers: serials, changed },
        });
        this.deps.logger.info(
            { dropId, bundleId, mode, skuIds: ids, changed, actorId: actor.userId },
            'exclusive tier units changed by HitBox',
        );

        return { bundleId, name: after.name, serialNumbers: serialsOf(after), changed };
    }

    private async requireDrop(dropId: string) {
        const drop = await this.deps.drops.findDrop(dropId);
        if (!drop) {
            throw AppError.notFound('Drop not found.', DROP_CONTENT_ERROR_CODES.DROP_NOT_FOUND);
        }
        return drop;
    }

    private async requireTier(dropId: string, bundleId: string): Promise<DropContentRow> {
        const row = await this.deps.drops.findForDrop(dropId, bundleId);
        if (!row) {
            throw AppError.notFound('No such content on this drop.', DROP_CONTENT_ERROR_CODES.NOT_FOUND);
        }
        return row;
    }

    /** Full staff views, with files, previews and counts, for one drop's tiers. */
    private async views(dropId: string, rows: DropContentRow[]): Promise<AdminDropTierView[]> {
        const [holders, opened, items] = await Promise.all([
            this.deps.drops.holderCounts(
                rows.map((row) => ({ id: row.id, dropId, tier: tierOf(row), serials: serialsOf(row) })),
            ),
            this.deps.drops.openedCounts(rows.map((row) => row.id)),
            // Staff review the files themselves — moderation needs to see them.
            Promise.all(rows.map((row) => itemViews(row.contentBundleItems, this.deps.media, true))),
        ]);
        return rows.map((row, index) => ({
            bundleId: row.id,
            publicCode: row.publicCode,
            name: row.name,
            description: row.description,
            tier: tierOf(row),
            status: statusOf(row),
            isActive: row.isActive,
            removed: row.archivedAt !== null,
            archivedAt: row.archivedAt?.toISOString() ?? null,
            serialNumbers: serialsOf(row),
            items: items[index]!,
            itemCounts: itemCounts(row.contentBundleItems),
            itemTotal: row.contentBundleItems.length,
            holders: holders.get(row.id) ?? 0,
            openedBy: opened.get(row.id) ?? 0,
            moderation: moderationView(row),
            createdAt: row.createdAt.toISOString(),
            updatedAt: row.updatedAt.toISOString(),
            auditTrail: { resourceType: 'ContentBundle', resourceId: row.id },
        }));
    }

    private async requireExclusiveTier(dropId: string, bundleId: string): Promise<DropContentRow> {
        const row = await this.requireTier(dropId, bundleId);
        if (tierOf(row) !== 'EXCLUSIVE') {
            throw AppError.badRequest(
                'This is the regular tier — every owner of the drop opens it. Pick an exclusive tier.',
                DROP_CONTENT_ERROR_CODES.NOT_EXCLUSIVE,
            );
        }
        if (row.archivedAt) {
            throw AppError.conflict(
                'This tier is removed. Restore it first.',
                DROP_CONTENT_ERROR_CODES.ARCHIVED,
            );
        }
        return row;
    }
}

function statusOf(row: Pick<DropContentRow, 'isActive' | 'archivedAt'>): TierStatus {
    return row.archivedAt ? 'REMOVED' : row.isActive ? 'ON' : 'OFF';
}

function moderationView(row: Pick<DropContentRow, 'moderationLockedAt' | 'moderationReason' | 'moderatedById'>) {
    return {
        locked: row.moderationLockedAt != null,
        reason: row.moderationReason ?? null,
        lockedAt: row.moderationLockedAt?.toISOString() ?? null,
        byId: row.moderatedById ?? null,
    };
}

/** Empty for a bundle with no drop: the query excludes those, this is the backstop. */
function listRow(row: AdminDropContentRow): AdminDropContentListRow[] {
    const drop = row.drop;
    if (!drop) return [];
    return [{
        bundleId: row.id,
        publicCode: row.publicCode,
        name: row.name,
        tier: tierOf(row),
        status: statusOf(row),
        serialNumbers: serialsOf(row),
        itemCounts: itemCounts(row.contentBundleItems),
        itemTotal: row.contentBundleItems.length,
        moderation: moderationView(row),
        drop: {
            id: drop.id,
            publicCode: drop.publicCode,
            name: drop.name,
            status: drop.status,
            totalSupply: drop.totalSupply,
        },
        artist: drop.artist ?? null,
        createdAt: row.createdAt.toISOString(),
        updatedAt: row.updatedAt.toISOString(),
    }];
}

function moderationSnapshot(row: DropContentRow) {
    return {
        name: row.name,
        isActive: row.isActive,
        archivedAt: row.archivedAt?.toISOString() ?? null,
        moderationLockedAt: row.moderationLockedAt?.toISOString() ?? null,
        moderationReason: row.moderationReason ?? null,
        itemCount: row.contentBundleItems.length,
        serialCount: row.eligibleSerials.length,
    };
}

function conflict(message: string, code: string): AppError {
    return AppError.conflict(message, code);
}

function notModerated(what: 'paused' | 'removed'): AppError {
    return AppError.conflict(
        `The artist ${what} this content themselves, so it is theirs to bring back. ` +
        'HitBox can only undo a switch-off or removal HitBox made.',
        CONTENT_ERROR_CODES.NOT_MODERATED,
    );
}

/**
 * Every requested SKU must exist, belong to this drop, and be unclaimed with
 * no owner. All problems are reported at once, by SKU.
 */
export function assertUnitsSelectable(units: LockedUnit[], requested: string[], dropId: string): void {
    const found = new Map(units.map((unit) => [unit.id, unit]));
    const notInDrop = requested.filter((id) => found.get(id)?.productId !== dropId);
    if (notInDrop.length > 0) {
        throw AppError.badRequest(
            'Some SKUs are not units of this drop.',
            DROP_CONTENT_ERROR_CODES.UNIT_NOT_IN_DROP,
            { skuIds: notInDrop },
        );
    }
    const claimed = units.filter((unit) => !isSelectable(unit.claimedStatus, unit.owned));
    if (claimed.length > 0) {
        throw AppError.conflict(
            'Some SKUs are already claimed or owned, so their exclusive content can no longer change.',
            DROP_CONTENT_ERROR_CODES.UNIT_CLAIMED,
            {
                units: claimed.map((unit) => ({
                    skuId: unit.id,
                    serialNumber: unit.serialNumber,
                    claimedStatus: unit.claimedStatus,
                    owned: unit.owned,
                })),
            },
        );
    }
}

/**
 * The artist panel's form of the same rule: a serial list may not add or
 * remove a unit that is already claimed or owned. Reported by serial number,
 * which is how the artist names units.
 *
 * The artist is claim-blind (`isClaimBlind`, @hitbox/shared),
 * so the refusal still blocks the save but says only that the unit cannot be
 * assigned: no claim state, no ownership flag, no unit id. The admin form
 * (`assertUnitsSelectable`, above) keeps the detail.
 */
export function assertNoSettledUnits(units: LockedUnit[]): void {
    const settled = units.filter((unit) => !isSelectable(unit.claimedStatus, unit.owned));
    if (settled.length === 0) return;
    const serials = settled.map((unit) => unit.serialNumber).sort((a, b) => a - b);
    throw AppError.conflict(
        `Unit${serials.length > 1 ? 's' : ''} ${serials.map((n) => `#${n}`).join(', ')} ` +
        'cannot be assigned to this tier.',
        DROP_CONTENT_ERROR_CODES.UNIT_CLAIMED,
        { units: serials.map((serialNumber) => ({ serialNumber })) },
    );
}

function isSelectable(claimedStatus: string, owned: boolean): boolean {
    return claimedStatus === 'UNCLAIMED' && !owned;
}

function toUnitView(unit: AdminUnitRow, exclusive: DropContentRow[]): AdminDropUnitView {
    return {
        skuId: unit.id,
        publicCode: unit.publicCode,
        skuCode: unit.skuCode,
        serialNumber: unit.serialNumber,
        variantId: unit.variantId,
        variant: unit.variant ? { variantCode: unit.variant.variantCode, label: unit.variant.label } : null,
        claimedStatus: unit.claimedStatus,
        owned: unit.ownerId !== null,
        selectable: isSelectable(unit.claimedStatus, unit.ownerId !== null),
        exclusiveTiers: exclusive
            .filter((row) => serialsOf(row).includes(unit.serialNumber))
            .map((row) => ({ bundleId: row.id, name: row.name })),
    };
}
