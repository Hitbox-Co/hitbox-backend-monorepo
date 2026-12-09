import { randomBytes, randomUUID } from 'node:crypto';
import { AppError } from '@hitbox/shared';
import { DISCOUNT_AUDIT_EVENTS, DISCOUNT_ERROR_CODES } from '../constants/discounts.constant';
import type {
    CreateCouponsDto, CreateDiscountDto, UpdateCouponDto, UpdateDiscountDto,
} from '../dto/discounts.dto';
import { ruleProblem } from '../dto/discounts.dto';
import type { DiscountAdminRepository } from '../repository/discount-admin.repository';

/** The slice of the audit recorder this module writes through (matches the others' ports). */
export interface DiscountsAuditRecorder {
    record(input: {
        eventType: string;
        actor: { type: 'HITBOX_EMPLOYEE'; id: string };
        result: 'SUCCESS';
        resource: { type: string; id: string };
        beforeState: never | null;
        afterState: never | null;
        correlationId: string;
    }): Promise<void>;
}

export interface DiscountAdminServiceDeps {
    admin: DiscountAdminRepository;
    audit: DiscountsAuditRecorder;
}

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I: codes get read aloud and retyped

function randomCode(prefix: string, length: number): string {
    const bytes = randomBytes(length);
    const body = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
    return `${prefix ? prefix.toUpperCase() + '-' : ''}${body}`;
}

/** Staff operations on discounts and codes. Every change is audited. */
export class DiscountAdminService {
    constructor(private readonly deps: DiscountAdminServiceDeps) { }

    list(query: Parameters<DiscountAdminRepository['list']>[0]) {
        return this.deps.admin.list(query).then((r) => ({
            items: r.items.map(discountView), total: r.total, page: query.page, limit: query.limit,
        }));
    }

    async get(id: string) {
        const found = await this.require(id);
        const usage = await this.deps.admin.usageSummary(id);
        return { ...discountView(found), usage };
    }

    async create(dto: CreateDiscountDto, actorId: string) {
        const problem = ruleProblem(dto);
        if (problem) throw AppError.badRequest(problem, DISCOUNT_ERROR_CODES.INVALID_RULE);
        if (await this.deps.admin.campaignKeyTaken(dto.campaignKey)) {
            throw AppError.conflict('That campaign key is already used.', DISCOUNT_ERROR_CODES.CAMPAIGN_KEY_TAKEN);
        }
        const created = await this.deps.admin.create(dto, actorId);
        await this.audit(DISCOUNT_AUDIT_EVENTS.DISCOUNT_CREATE, actorId, 'Discount', created.id, null, discountView(created));
        return discountView(created);
    }

    async update(id: string, dto: UpdateDiscountDto, actorId: string) {
        const existing = await this.require(id);
        const merged = {
            type: dto.type ?? existing.type,
            scope: dto.scope ?? existing.scope,
            percentBps: dto.percentBps === undefined ? existing.percentBps : dto.percentBps,
            markets: dto.markets ?? existing.markets,
            targets: dto.targets ?? existing.targets,
            startsAt: dto.startsAt === undefined ? existing.startsAt : dto.startsAt,
            endsAt: dto.endsAt === undefined ? existing.endsAt : dto.endsAt,
        };
        const problem = ruleProblem(merged);
        if (problem) throw AppError.badRequest(problem, DISCOUNT_ERROR_CODES.INVALID_RULE);
        if (existing.status === 'ARCHIVED') {
            throw AppError.badRequest('An archived discount cannot be edited.', DISCOUNT_ERROR_CODES.INVALID_RULE);
        }
        const updated = await this.deps.admin.update(id, dto);
        const event = dto.status === 'ARCHIVED' ? DISCOUNT_AUDIT_EVENTS.DISCOUNT_ARCHIVE : DISCOUNT_AUDIT_EVENTS.DISCOUNT_UPDATE;
        await this.audit(event, actorId, 'Discount', id, discountView(existing), discountView(updated));
        return discountView(updated);
    }

    /** Deleting never removes a row an order may point at: it archives, which stops every code. */
    async archive(id: string, actorId: string) {
        await this.update(id, { status: 'ARCHIVED' }, actorId);
    }

    // ── Coupons ─────────────────────────────────────────────────────────────

    async listCoupons(discountId: string, query: Parameters<DiscountAdminRepository['listCoupons']>[1]) {
        await this.require(discountId);
        const r = await this.deps.admin.listCoupons(discountId, query);
        return { items: r.items.map(couponView), total: r.total, page: query.page, limit: query.limit };
    }

    async createCoupons(discountId: string, dto: CreateCouponsDto, actorId: string) {
        const discount = await this.require(discountId);
        if (discount.status === 'ARCHIVED') {
            throw AppError.badRequest('An archived discount cannot get new codes.', DISCOUNT_ERROR_CODES.INVALID_RULE);
        }
        let codes: string[];
        if (dto.code) codes = [dto.code.toUpperCase()];
        else if (dto.codes) codes = [...new Set(dto.codes.map((c) => c.toUpperCase()))];
        else {
            const g = dto.generate!;
            const set = new Set<string>();
            while (set.size < g.count) set.add(randomCode(g.prefix, g.length));
            codes = [...set];
        }
        const taken = await this.deps.admin.existingCodes(codes);
        if (taken.length > 0) {
            // A generated batch just retries the collisions; typed codes are the admin's to fix.
            if (!dto.generate) {
                throw AppError.conflict('Some codes already exist.', DISCOUNT_ERROR_CODES.CODE_TAKEN, { codes: taken.slice(0, 20) });
            }
            codes = codes.filter((c) => !taken.includes(c));
        }
        const created = await this.deps.admin.createCoupons(discountId, codes, {
            maxRedemptions: dto.maxRedemptions ?? null,
            maxPerUser: dto.maxPerUser ?? null,
            assignedUserId: dto.assignedUserId ?? null,
            isPublic: dto.isPublic ?? false,
            expiresAt: dto.expiresAt ?? null,
        });
        await this.audit(DISCOUNT_AUDIT_EVENTS.COUPON_CREATE, actorId, 'Discount', discountId, null, { created, sample: codes.slice(0, 5) } as never);
        return { created, codes: codes.length <= 100 ? codes : undefined };
    }

    async updateCoupon(couponId: string, dto: UpdateCouponDto, actorId: string) {
        const existing = await this.deps.admin.findCoupon(couponId);
        if (!existing) throw AppError.notFound('Coupon not found.', DISCOUNT_ERROR_CODES.COUPON_NOT_FOUND);
        const updated = await this.deps.admin.updateCoupon(couponId, dto);
        await this.audit(DISCOUNT_AUDIT_EVENTS.COUPON_UPDATE, actorId, 'Coupon', couponId, couponView(existing), couponView(updated));
        return couponView(updated);
    }

    async redemptions(discountId: string, query: Parameters<DiscountAdminRepository['listRedemptions']>[1]) {
        await this.require(discountId);
        const r = await this.deps.admin.listRedemptions(discountId, query);
        return {
            items: r.items.map((x) => ({
                id: x.id, code: x.coupon.code, orderId: x.orderId, userId: x.userId, status: x.status,
                amountMinor: x.amountMinor, reservedAt: x.reservedAt, redeemedAt: x.redeemedAt,
                releasedAt: x.releasedAt, releaseReason: x.releaseReason,
            })),
            total: r.total, page: query.page, limit: query.limit,
        };
    }

    private async require(id: string) {
        const found = await this.deps.admin.find(id);
        if (!found) throw AppError.notFound('Discount not found.', DISCOUNT_ERROR_CODES.NOT_FOUND);
        return found;
    }

    private audit(eventType: string, actorId: string, type: string, id: string, before: unknown, after: unknown) {
        return this.deps.audit.record({
            eventType,
            actor: { type: 'HITBOX_EMPLOYEE', id: actorId },
            result: 'SUCCESS',
            resource: { type, id },
            beforeState: before as never,
            afterState: after as never,
            correlationId: randomUUID(),
        });
    }
}

type DiscountRow = NonNullable<Awaited<ReturnType<DiscountAdminRepository['find']>>>;

function discountView(d: DiscountRow) {
    return {
        id: d.id, campaignKey: d.campaignKey, name: d.name, description: d.description,
        type: d.type, scope: d.scope, percentBps: d.percentBps, maxDiscountMinor: d.maxDiscountMinor,
        minOrderMinor: d.minOrderMinor, status: d.status, startsAt: d.startsAt, endsAt: d.endsAt,
        firstOrderOnly: d.firstOrderOnly, newUserOnly: d.newUserOnly, newUserWindowDays: d.newUserWindowDays,
        combinable: d.combinable, isAutomatic: d.isAutomatic, priority: d.priority,
        maxRedemptions: d.maxRedemptions, maxPerUser: d.maxPerUser,
        targets: d.targets.map((t) => ({ kind: t.kind, mode: t.mode, targetRef: t.targetRef })),
        markets: d.markets.map((m) => ({ marketId: m.marketId, fixedMinor: m.fixedMinor, currency: m.currency })),
        createdAt: d.createdAt, updatedAt: d.updatedAt,
    };
}

function couponView(c: {
    id: string; discountId: string; code: string; isActive: boolean; maxRedemptions: number | null;
    maxPerUser: number | null; assignedUserId: string | null; isPublic: boolean; expiresAt: Date | null;
    redeemedCount: number; reservedCount: number; createdAt: Date;
}) {
    return {
        id: c.id, discountId: c.discountId, code: c.code, isActive: c.isActive,
        maxRedemptions: c.maxRedemptions, maxPerUser: c.maxPerUser, assignedUserId: c.assignedUserId,
        isPublic: c.isPublic, expiresAt: c.expiresAt, redeemedCount: c.redeemedCount, reservedCount: c.reservedCount, createdAt: c.createdAt,
    };
}
