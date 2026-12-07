import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import type { PrismaClient } from '@hitbox/database';
import type { AppliedDiscount, BuyerFacts, CouponRule, DiscountRule } from '../domain/types';

type Db = PrismaClient | Prisma.TransactionClient;

const discountInclude = {
    targets: true,
    markets: true,
} satisfies Prisma.DiscountInclude;

type DiscountRow = Prisma.DiscountGetPayload<{ include: typeof discountInclude }>;

/** Orders whose discount counts as used: paid, or still waiting for payment. */
const LIVE_ORDER_STATUSES = ['PENDING_PAYMENT', 'PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED', 'REFUNDED'];

/**
 * Persistence for discounts and coupons: loading the rules the engine needs, and the
 * reserve / redeem / release lifecycle that runs inside the order transactions.
 */
export class DiscountRepository {
    constructor(private readonly prisma: PrismaClient) { }

    /** The client, for callers that need to read rules outside a transaction. */
    get client(): PrismaClient {
        return this.prisma;
    }

    // ── Loading rules for the engine ────────────────────────────────────────

    async findCouponByCode(code: string) {
        return this.prisma.coupon.findUnique({
            where: { code: code.trim().toUpperCase() },
            include: { discount: { include: discountInclude } },
        });
    }

    listAutomatic(): Promise<DiscountRow[]> {
        return this.prisma.discount.findMany({
            where: { isAutomatic: true, status: 'ACTIVE', archivedAt: null },
            include: discountInclude,
            orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
        });
    }

    /** Collection, artist and category of drops, for targeting lines the caller knows only by drop id. */
    async dropFacts(ids: string[]): Promise<Map<string, { collectionId: string | null; artistId: string | null; category: string | null }>> {
        const rows = await this.prisma.drop.findMany({
            where: { id: { in: ids } },
            select: { id: true, collectionId: true, artistId: true, category: true },
        });
        return new Map(rows.map((r) => [r.id, { collectionId: r.collectionId, artistId: r.artistId, category: r.category }]));
    }

    async buyerFacts(userId: string): Promise<BuyerFacts> {
        const [user, paid] = await Promise.all([
            this.prisma.user.findUnique({ where: { id: userId }, select: { createdAt: true } }),
            this.prisma.order.count({
                where: { buyerId: userId, status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] } },
            }),
        ]);
        return { paidOrderCount: paid, accountCreatedAt: user?.createdAt ?? new Date() };
    }

    /** Uses of a discount that still count: orders that are paid or still holding the offer. */
    async discountUsage(db: Db, discountId: string, userId: string): Promise<{ total: number; byUser: number }> {
        const rows = await db.$queryRaw<{ total: bigint; by_user: bigint }[]>(Prisma.sql`
            SELECT COUNT(*) AS total,
                   COUNT(*) FILTER (WHERE o."buyerId" = ${userId}::uuid) AS by_user
            FROM "OrderDiscount" od
            JOIN "Order" o ON o."id" = od."orderId"
            WHERE od."discountId" = ${discountId}::uuid
              AND o."status"::text IN (${Prisma.join(LIVE_ORDER_STATUSES)})`);
        return { total: Number(rows[0]?.total ?? 0), byUser: Number(rows[0]?.by_user ?? 0) };
    }

    /** Live uses of a code: redeemed, or reserved and not yet expired. */
    async couponUsage(db: Db, couponId: string, userId: string, now: Date): Promise<{ live: number; byUser: number; redeemed: number; reserved: number }> {
        const live = { OR: [{ status: 'REDEEMED' as const }, { status: 'RESERVED' as const, expiresAt: { gt: now } }] };
        const [all, mine, redeemed, reserved] = await Promise.all([
            db.couponReservation.count({ where: { couponId, ...live } }),
            db.couponReservation.count({ where: { couponId, userId, ...live } }),
            db.couponReservation.count({ where: { couponId, status: 'REDEEMED' } }),
            db.couponReservation.count({ where: { couponId, status: 'RESERVED', expiresAt: { gt: now } } }),
        ]);
        return { live: all, byUser: mine, redeemed, reserved };
    }

    async toRule(db: Db, row: DiscountRow, userId: string): Promise<DiscountRule> {
        const usage = await this.discountUsage(db, row.id, userId);
        return {
            id: row.id,
            campaignKey: row.campaignKey,
            type: row.type,
            scope: row.scope,
            percentBps: row.percentBps,
            maxDiscountMinor: row.maxDiscountMinor,
            minOrderMinor: row.minOrderMinor,
            status: row.status,
            startsAt: row.startsAt,
            endsAt: row.endsAt,
            firstOrderOnly: row.firstOrderOnly,
            newUserOnly: row.newUserOnly,
            newUserWindowDays: row.newUserWindowDays,
            combinable: row.combinable,
            isAutomatic: row.isAutomatic,
            priority: row.priority,
            maxRedemptions: row.maxRedemptions,
            maxPerUser: row.maxPerUser,
            usedCount: usage.total,
            usedByBuyer: usage.byUser,
            targets: row.targets.map((t) => ({ kind: t.kind, mode: t.mode, targetRef: t.targetRef })),
            markets: row.markets.map((m) => ({ marketId: m.marketId, fixedMinor: m.fixedMinor, currency: m.currency })),
        };
    }

    async toCouponRule(
        db: Db,
        coupon: { id: string; code: string; isActive: boolean; maxRedemptions: number | null; maxPerUser: number | null; assignedUserId: string | null; expiresAt: Date | null },
        userId: string,
        now: Date,
    ): Promise<CouponRule> {
        const usage = await this.couponUsage(db, coupon.id, userId, now);
        return {
            id: coupon.id,
            code: coupon.code,
            isActive: coupon.isActive,
            maxRedemptions: coupon.maxRedemptions,
            maxPerUser: coupon.maxPerUser,
            assignedUserId: coupon.assignedUserId,
            expiresAt: coupon.expiresAt,
            redeemedCount: usage.redeemed,
            reservedCount: usage.reserved,
            usedByBuyer: usage.byUser,
        };
    }

    // ── Lifecycle, inside the order's transaction ───────────────────────────

    /**
     * Records what was applied to the order. For a coupon: locks the coupon row, takes a
     * transaction-scoped advisory lock on (coupon, user), recounts the live uses against both
     * limits and inserts the RESERVED row. `onLimit` is called when a limit was lost to a
     * concurrent buyer, and must throw. Idempotent per (coupon, order).
     */
    async reserve(
        tx: Prisma.TransactionClient,
        input: {
            orderId: string;
            buyerId: string;
            currency: string;
            applied: AppliedDiscount[];
            expiresAt: Date;
            now: Date;
        },
        onLimit: (code: 'COUPON_USAGE_LIMIT_REACHED' | 'USER_USAGE_LIMIT_REACHED') => never,
    ): Promise<void> {
        for (const applied of input.applied) {
            const discount = await tx.discount.findUnique({
                where: { id: applied.discountId },
                select: { maxRedemptions: true, maxPerUser: true },
            });
            // Discount-level limits: serialise on the discount so two buyers cannot both take the last use.
            if (discount && (discount.maxRedemptions != null || discount.maxPerUser != null)) {
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'discount:' + applied.discountId}))`;
                const usage = await this.discountUsage(tx, applied.discountId, input.buyerId);
                if (discount.maxRedemptions != null && usage.total >= discount.maxRedemptions) onLimit('COUPON_USAGE_LIMIT_REACHED');
                if (discount.maxPerUser != null && usage.byUser >= discount.maxPerUser) onLimit('USER_USAGE_LIMIT_REACHED');
            }

            if (applied.couponId) {
                const [coupon] = await tx.$queryRaw<{ id: string; maxRedemptions: number | null; maxPerUser: number | null }[]>(Prisma.sql`
                    SELECT "id", "maxRedemptions", "maxPerUser" FROM "Coupon"
                    WHERE "id" = ${applied.couponId}::uuid FOR UPDATE`);
                await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${'coupon:' + applied.couponId + ':' + input.buyerId}))`;
                const existing = await tx.couponReservation.findUnique({
                    where: { couponId_orderId: { couponId: applied.couponId, orderId: input.orderId } },
                });
                if (!existing && coupon) {
                    const usage = await this.couponUsage(tx, applied.couponId, input.buyerId, input.now);
                    if (coupon.maxRedemptions != null && usage.live >= coupon.maxRedemptions) onLimit('COUPON_USAGE_LIMIT_REACHED');
                    if (coupon.maxPerUser != null && usage.byUser >= coupon.maxPerUser) onLimit('USER_USAGE_LIMIT_REACHED');
                    await tx.couponReservation.create({
                        data: {
                            id: randomUUID(),
                            couponId: applied.couponId,
                            orderId: input.orderId,
                            userId: input.buyerId,
                            status: 'RESERVED',
                            amountMinor: applied.amountMinor,
                            reservedAt: input.now,
                            expiresAt: input.expiresAt,
                        },
                    });
                    await tx.coupon.update({
                        where: { id: applied.couponId },
                        data: { reservedCount: { increment: 1 }, updatedAt: input.now },
                    });
                }
            }

            const od = await tx.orderDiscount.upsert({
                where: { orderId_discountId: { orderId: input.orderId, discountId: applied.discountId } },
                create: {
                    id: randomUUID(),
                    orderId: input.orderId,
                    discountId: applied.discountId,
                    couponId: applied.couponId,
                    couponCode: applied.couponCode,
                    campaignKey: applied.campaignKey,
                    type: applied.type,
                    appliedValue: applied.appliedValue,
                    amountMinor: applied.amountMinor,
                    currency: input.currency as never,
                    shippingAmountMinor: applied.shippingAmountMinor,
                    createdAt: input.now,
                },
                update: {},
            });
            for (const line of applied.lines) {
                await tx.orderLineDiscount.upsert({
                    where: { orderDiscountId_orderLineId: { orderDiscountId: od.id, orderLineId: line.lineId } },
                    create: {
                        id: randomUUID(),
                        orderDiscountId: od.id,
                        orderLineId: line.lineId,
                        amountMinor: line.amountMinor + line.shippingMinor,
                    },
                    update: {},
                });
            }
        }
    }

    /** RESERVED to REDEEMED. Guarded, so a replayed webhook changes nothing. */
    async redeem(tx: Prisma.TransactionClient, orderId: string, now: Date): Promise<number> {
        const rows = await tx.couponReservation.findMany({ where: { orderId, status: 'RESERVED' }, select: { id: true, couponId: true } });
        let moved = 0;
        for (const row of rows) {
            const done = await tx.couponReservation.updateMany({
                where: { id: row.id, status: 'RESERVED' },
                data: { status: 'REDEEMED', redeemedAt: now },
            });
            if (done.count > 0) {
                moved += 1;
                await tx.coupon.update({
                    where: { id: row.couponId },
                    data: { reservedCount: { decrement: 1 }, redeemedCount: { increment: 1 }, updatedAt: now },
                });
            }
        }
        return moved;
    }

    /** RESERVED to RELEASED. A REDEEMED coupon is never released (a paid order keeps its use). */
    async release(tx: Prisma.TransactionClient, orderId: string, reason: string, now: Date): Promise<number> {
        const rows = await tx.couponReservation.findMany({ where: { orderId, status: 'RESERVED' }, select: { id: true, couponId: true } });
        let moved = 0;
        for (const row of rows) {
            const done = await tx.couponReservation.updateMany({
                where: { id: row.id, status: 'RESERVED' },
                data: { status: 'RELEASED', releasedAt: now, releaseReason: reason.slice(0, 100) },
            });
            if (done.count > 0) {
                moved += 1;
                await tx.coupon.update({
                    where: { id: row.couponId },
                    data: { reservedCount: { decrement: 1 }, updatedAt: now },
                });
            }
        }
        return moved;
    }
}
