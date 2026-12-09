import { Router } from 'express';
import type { Request, RequestHandler } from 'express';
import type { PrismaClient } from '@hitbox/database';
import { createRateLimiter } from '@hitbox/shared';
import {
    COUPON_RATE_LIMIT,
    DISCOUNT_READ_CAPABILITY,
    DISCOUNT_WRITE_CAPABILITY,
} from './constants/discounts.constant';
import { CartCouponController, DiscountAdminController } from './controller/discount.controller';
import type { DiscountCallerResolver } from './controller/discount.controller';
import { DiscountAdminRepository } from './repository/discount-admin.repository';
import { DiscountRepository } from './repository/discount.repository';
import { CartCouponService } from './service/cart-coupon.service';
import { DiscountAdminService } from './service/discount-admin.service';
import type { DiscountsAuditRecorder } from './service/discount-admin.service';
import { DiscountPricingService } from './service/discount-pricing.service';

/** Structural guard: the shape of `requirePermission`, passed in by bootstrap. */
export interface DiscountsPermissionGuard {
    requirePermission(
        capability: string,
        options?: { context?: (req: Request) => unknown; globalOnly?: boolean },
    ): RequestHandler;
}

export interface DiscountsModuleDeps {
    prisma: PrismaClient;
    guard: DiscountsPermissionGuard;
    audit: DiscountsAuditRecorder;
    resolveCaller: DiscountCallerResolver;
    /** The signed-in buyer's user id. */
    resolveBuyer: (req: Request) => string;
}

export interface DiscountsModule {
    /** Hand to orders (IDiscountPricing) and payments (IDiscountPreview). */
    pricing: DiscountPricingService;
    /** Staff: `/admin/discounts`. */
    createRouter(requireAuth: RequestHandler): Router;
    /** Buyer: `/cart/coupon` (apply, show, remove). */
    createCartCouponRouter(requireAuth: RequestHandler): Router;
    /** Buyer: `/coupons?marketId=` (pick from), `/coupons/available` (assigned to them). */
    createCouponsRouter(requireAuth: RequestHandler): Router;
}

export function createDiscountsModule(deps: DiscountsModuleDeps): DiscountsModule {
    const repo = new DiscountRepository(deps.prisma);
    const pricing = new DiscountPricingService(repo);
    const adminService = new DiscountAdminService({ admin: new DiscountAdminRepository(deps.prisma), audit: deps.audit });
    const admin = new DiscountAdminController(adminService, deps.resolveCaller);
    const cart = new CartCouponController(new CartCouponService(repo), deps.resolveBuyer);

    /** Per user (the session), with a looser per-IP net behind it. */
    const perUser = createRateLimiter({
        windowMs: COUPON_RATE_LIMIT.windowMs,
        max: COUPON_RATE_LIMIT.perUser,
        prefix: 'coupon-user',
        keyGenerator: (req: Request) => deps.resolveBuyer(req) || req.ip || 'anon',
    });
    const perIp = createRateLimiter({
        windowMs: COUPON_RATE_LIMIT.windowMs,
        max: COUPON_RATE_LIMIT.perIp,
        prefix: 'coupon-ip',
    });

    return {
        pricing,

        createRouter(requireAuth) {
            const router = Router();
            router.use(requireAuth);
            const read = deps.guard.requirePermission(DISCOUNT_READ_CAPABILITY, { globalOnly: true });
            const write = deps.guard.requirePermission(DISCOUNT_WRITE_CAPABILITY, { globalOnly: true });

            router.get('/', read, admin.list);
            router.post('/', write, admin.create);
            // Before '/:id' so "coupons" is never read as a discount id.
            router.patch('/coupons/:couponId', write, admin.updateCoupon);
            router.get('/:id', read, admin.get);
            router.patch('/:id', write, admin.update);
            router.delete('/:id', write, admin.archive);
            router.get('/:id/coupons', read, admin.listCoupons);
            router.post('/:id/coupons', write, admin.createCoupons);
            router.get('/:id/redemptions', read, admin.redemptions);
            return router;
        },

        createCartCouponRouter(requireAuth) {
            const router = Router();
            router.use(requireAuth);
            router.get('/', cart.current);
            router.put('/', perIp, perUser, cart.apply);
            router.post('/', perIp, perUser, cart.apply);
            router.delete('/', cart.remove);
            return router;
        },

        createCouponsRouter(requireAuth) {
            const router = Router();
            router.use(requireAuth);
            router.get('/', cart.forMarket);
            router.get('/available', cart.available);
            return router;
        },
    };
}

export { COUPON_RATE_LIMIT };
