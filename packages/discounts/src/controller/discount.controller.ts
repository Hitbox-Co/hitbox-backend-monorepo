import type { Request, RequestHandler } from 'express';
import { AppError, asyncHandler } from '@hitbox/shared';
import {
    cartCouponSchema,
    couponIdParamSchema,
    createCouponsSchema,
    createDiscountSchema,
    idParamSchema,
    listCouponsQuerySchema,
    listDiscountsQuerySchema,
    listMarketCouponsQuerySchema,
    listRedemptionsQuerySchema,
    updateCouponSchema,
    updateDiscountSchema,
} from '../dto/discounts.dto';
import type { CartCouponService } from '../service/cart-coupon.service';
import type { DiscountAdminService } from '../service/discount-admin.service';

export type DiscountCallerResolver = (req: Request) => Promise<{ userId: string }>;

/** Staff endpoints: discounts, codes, redemptions. */
export class DiscountAdminController {
    constructor(
        private readonly service: DiscountAdminService,
        private readonly resolveCaller: DiscountCallerResolver,
    ) { }

    list: RequestHandler = asyncHandler(async (req, res) => {
        res.json({ data: await this.service.list(listDiscountsQuerySchema.parse(req.query)) });
    });

    get: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        res.json({ data: await this.service.get(id) });
    });

    create: RequestHandler = asyncHandler(async (req, res) => {
        const dto = createDiscountSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.status(201).json({ data: await this.service.create(dto, caller.userId) });
    });

    update: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        const dto = updateDiscountSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.json({ data: await this.service.update(id, dto, caller.userId) });
    });

    archive: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        const caller = await this.resolveCaller(req);
        await this.service.archive(id, caller.userId);
        res.status(204).end();
    });

    listCoupons: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        res.json({ data: await this.service.listCoupons(id, listCouponsQuerySchema.parse(req.query)) });
    });

    createCoupons: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        const dto = createCouponsSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.status(201).json({ data: await this.service.createCoupons(id, dto, caller.userId) });
    });

    updateCoupon: RequestHandler = asyncHandler(async (req, res) => {
        const { couponId } = couponIdParamSchema.parse(req.params);
        const dto = updateCouponSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.json({ data: await this.service.updateCoupon(couponId, dto, caller.userId) });
    });

    redemptions: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        res.json({ data: await this.service.redemptions(id, listRedemptionsQuerySchema.parse(req.query)) });
    });
}

/** Buyer endpoints. The user always comes from the session, never from the body. */
export class CartCouponController {
    constructor(
        private readonly service: CartCouponService,
        private readonly resolveBuyer: (req: Request) => string,
    ) { }

    private buyer(req: Request): string {
        const id = this.resolveBuyer(req);
        if (!id) throw AppError.unauthorized();
        return id;
    }

    apply: RequestHandler = asyncHandler(async (req, res) => {
        const { code } = cartCouponSchema.parse(req.body);
        res.json({ data: await this.service.apply(this.buyer(req), code) });
    });

    current: RequestHandler = asyncHandler(async (req, res) => {
        res.json({ data: await this.service.current(this.buyer(req)) });
    });

    remove: RequestHandler = asyncHandler(async (req, res) => {
        await this.service.remove(this.buyer(req));
        res.status(204).end();
    });

    available: RequestHandler = asyncHandler(async (req, res) => {
        res.json({ data: await this.service.available(this.buyer(req)) });
    });

    /** Coupons the buyer can pick from in a market: public ones plus those assigned to them. */
    forMarket: RequestHandler = asyncHandler(async (req, res) => {
        const { marketId } = listMarketCouponsQuerySchema.parse(req.query);
        res.json({ data: await this.service.listForMarket(this.buyer(req), marketId) });
    });
}
