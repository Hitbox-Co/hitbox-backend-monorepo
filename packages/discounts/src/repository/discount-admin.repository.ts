import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import type { PrismaClient } from '@hitbox/database';
import type { CreateDiscountDto, UpdateCouponDto, UpdateDiscountDto } from '../dto/discounts.dto';

const include = { targets: true, markets: true } satisfies Prisma.DiscountInclude;

/** Staff-side reads and writes of discounts, codes and their redemptions. */
export class DiscountAdminRepository {
    constructor(private readonly prisma: PrismaClient) { }

    async list(input: { status?: string | undefined; q?: string | undefined; page: number; limit: number }) {
        const where: Prisma.DiscountWhereInput = {
            ...(input.status ? { status: input.status as never } : {}),
            ...(input.q
                ? { OR: [{ name: { contains: input.q, mode: 'insensitive' } }, { campaignKey: { contains: input.q, mode: 'insensitive' } }] }
                : {}),
        };
        const [items, total] = await Promise.all([
            this.prisma.discount.findMany({
                where, include, orderBy: { createdAt: 'desc' },
                skip: (input.page - 1) * input.limit, take: input.limit,
            }),
            this.prisma.discount.count({ where }),
        ]);
        return { items, total };
    }

    find(id: string) {
        return this.prisma.discount.findUnique({ where: { id }, include });
    }

    campaignKeyTaken(key: string): Promise<boolean> {
        return this.prisma.discount.count({ where: { campaignKey: key } }).then((n) => n > 0);
    }

    create(dto: CreateDiscountDto, createdBy: string) {
        const now = new Date();
        const id = randomUUID();
        return this.prisma.discount.create({
            data: {
                id,
                campaignKey: dto.campaignKey,
                name: dto.name,
                description: dto.description ?? null,
                type: dto.type,
                scope: dto.scope,
                percentBps: dto.percentBps ?? null,
                maxDiscountMinor: dto.maxDiscountMinor ?? null,
                minOrderMinor: dto.minOrderMinor ?? null,
                status: dto.status,
                startsAt: dto.startsAt ?? null,
                endsAt: dto.endsAt ?? null,
                firstOrderOnly: dto.firstOrderOnly,
                newUserOnly: dto.newUserOnly,
                newUserWindowDays: dto.newUserWindowDays,
                combinable: dto.combinable,
                isAutomatic: dto.isAutomatic,
                priority: dto.priority,
                maxRedemptions: dto.maxRedemptions ?? null,
                maxPerUser: dto.maxPerUser ?? null,
                createdBy,
                createdAt: now,
                updatedAt: now,
                targets: { create: dto.targets.map((t) => ({ id: randomUUID(), kind: t.kind, mode: t.mode, targetRef: t.targetRef })) },
                markets: {
                    create: dto.markets.map((m) => ({
                        id: randomUUID(), marketId: m.marketId, fixedMinor: m.fixedMinor ?? null, currency: m.currency ?? null,
                    })),
                },
            },
            include,
        });
    }

    update(id: string, dto: UpdateDiscountDto) {
        const { targets, markets, ...rest } = dto;
        const data: Prisma.DiscountUpdateInput = { ...rest, updatedAt: new Date() };
        if (rest.status === 'ARCHIVED') data.archivedAt = new Date();
        return this.prisma.$transaction(async (tx) => {
            if (targets) {
                await tx.discountTarget.deleteMany({ where: { discountId: id } });
                await tx.discountTarget.createMany({
                    data: targets.map((t) => ({ id: randomUUID(), discountId: id, kind: t.kind, mode: t.mode, targetRef: t.targetRef })),
                });
            }
            if (markets) {
                await tx.discountMarket.deleteMany({ where: { discountId: id } });
                await tx.discountMarket.createMany({
                    data: markets.map((m) => ({
                        id: randomUUID(), discountId: id, marketId: m.marketId, fixedMinor: m.fixedMinor ?? null, currency: m.currency ?? null,
                    })),
                });
            }
            return tx.discount.update({ where: { id }, data, include });
        });
    }

    // ── Coupons ─────────────────────────────────────────────────────────────

    listCoupons(discountId: string, input: { q?: string | undefined; active?: string | undefined; page: number; limit: number }) {
        const where: Prisma.CouponWhereInput = {
            discountId,
            ...(input.q ? { code: { contains: input.q.toUpperCase() } } : {}),
            ...(input.active ? { isActive: input.active === 'true' } : {}),
        };
        return Promise.all([
            this.prisma.coupon.findMany({
                where, orderBy: { createdAt: 'desc' }, skip: (input.page - 1) * input.limit, take: input.limit,
            }),
            this.prisma.coupon.count({ where }),
        ]).then(([items, total]) => ({ items, total }));
    }

    findCoupon(id: string) {
        return this.prisma.coupon.findUnique({ where: { id } });
    }

    existingCodes(codes: string[]): Promise<string[]> {
        return this.prisma.coupon.findMany({ where: { code: { in: codes } }, select: { code: true } }).then((r) => r.map((c) => c.code));
    }

    async createCoupons(
        discountId: string,
        codes: string[],
        limits: { maxRedemptions: number | null; maxPerUser: number | null; assignedUserId: string | null; isPublic: boolean; expiresAt: Date | null },
    ): Promise<number> {
        const now = new Date();
        const result = await this.prisma.coupon.createMany({
            data: codes.map((code) => ({
                id: randomUUID(), discountId, code, ...limits, createdAt: now, updatedAt: now,
            })),
            skipDuplicates: true,
        });
        return result.count;
    }

    updateCoupon(id: string, dto: UpdateCouponDto) {
        return this.prisma.coupon.update({ where: { id }, data: { ...dto, updatedAt: new Date() } });
    }

    // ── Redemptions and numbers ─────────────────────────────────────────────

    listRedemptions(discountId: string, input: { status?: string | undefined; page: number; limit: number }) {
        const where: Prisma.CouponReservationWhereInput = {
            coupon: { discountId },
            ...(input.status ? { status: input.status as never } : {}),
        };
        return Promise.all([
            this.prisma.couponReservation.findMany({
                where, include: { coupon: { select: { code: true } } },
                orderBy: { reservedAt: 'desc' }, skip: (input.page - 1) * input.limit, take: input.limit,
            }),
            this.prisma.couponReservation.count({ where }),
        ]).then(([items, total]) => ({ items, total }));
    }

    /** What a discount has cost: orders that used it and the money taken off. Cancelled orders do not count. */
    async usageSummary(discountId: string): Promise<{ orders: number; amountMinor: number }> {
        const rows = await this.prisma.$queryRaw<{ orders: bigint; amount: bigint | null }[]>(Prisma.sql`
            SELECT COUNT(*) AS orders, COALESCE(SUM(od."amountMinor"), 0) AS amount
            FROM "OrderDiscount" od JOIN "Order" o ON o."id" = od."orderId"
            WHERE od."discountId" = ${discountId}::uuid
              AND o."status"::text IN ('PAID','PROCESSING','SHIPPED','DELIVERED','REFUNDED')`);
        return { orders: Number(rows[0]?.orders ?? 0), amountMinor: Number(rows[0]?.amount ?? 0) };
    }
}
