import { Router } from 'express';
import type { Request, RequestHandler } from 'express';
import type { PrismaClient } from '@hitbox/database';
import { createModuleLogger, createRateLimiter } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import {
    DEFAULT_RETURN_WINDOW_DAYS,
    ORDER_CREATE_CAPABILITY,
    ORDER_REFUND_CAPABILITY,
    PAYMENTS_MODULE,
    PAYMENT_CONFIGURE_CAPABILITY,
    PAYMENT_MANAGE_CAPABILITY,
    PAYMENT_READ_CAPABILITY,
    QUOTE_RATE_LIMIT,
} from './constants/payments.constant';
import { PaymentsController } from './controller/payments.controller';
import type {
    BuyerResolver,
    PaymentAccessResolver,
} from './controller/payments.controller';
import { WebhookController } from './controller/webhook.controller';
import type { IPaymentsAuditRecorder } from './domain/interfaces/audit-recorder.port';
import { NOOP_PAYMENTS_AUDIT } from './domain/interfaces/audit-recorder.port';
import type { IClaimRevocation } from './domain/interfaces/claim-revocation.interface';
import type {
    IFinancePostings,
    IRoyaltyReversal,
} from './domain/interfaces/finance-postings.interface';
import type { IAddressBook, ITaxEstimator } from './domain/interfaces/checkout-support.interface';
import type { IDiscountPreview } from './domain/interfaces/discount-preview.interface';
import type { IOrderLedger } from './domain/interfaces/order-ledger.interface';
import type { IPaymentGateway } from './domain/interfaces/payment-gateway.interface';
import type { IReturnEvidenceMedia } from './domain/interfaces/return-evidence.interface';
import { DisputeRepository } from './repository/dispute.repository';
import { GatewayConfigRepository } from './repository/gateway-config.repository';
import { PaymentRepository } from './repository/payment.repository';
import { RefundRepository } from './repository/refund.repository';
import { OpenReturnsAdapter } from './domain/open-returns.adapter';
import { WebhookRepository } from './repository/webhook.repository';
import { CheckoutService } from './service/checkout.service';
import { DisputeService } from './service/dispute.service';
import { GatewayConfigService } from './service/gateway-config.service';
import { PaymentService } from './service/payment.service';
import { RefundService } from './service/refund.service';
import { GatewayFeeService } from './service/gateway-fee.service';
import { WebhookService } from './service/webhook.service';

/** Structural guard — the shape of `requirePermission`, not an import. */
export interface PaymentsPermissionGuard {
    requirePermission(
        capability: string,
        options?: { context?: (req: Request) => unknown; globalOnly?: boolean },
    ): RequestHandler;
}

export interface PaymentsModuleDeps {
    prisma: PrismaClient;
    eventBus: IEventBus;
    guard: PaymentsPermissionGuard;
    resolveAccess: PaymentAccessResolver;
    resolveBuyer: BuyerResolver;

    // ── Ports (consumer-defined here, implemented elsewhere) ────────────────
    /** Orders: place, settle, cancel, refund an order; release stock holds. */
    orders: IOrderLedger;
    /** Finance: book the sale, the refund, the chargeback, the correction. */
    finance: IFinancePostings;
    /** Finance: un-earn the artist's royalty when money goes back. */
    royalties: IRoyaltyReversal;
    /** Claims: revoke ownership and quarantine the tag on a refund. */
    claims: IClaimRevocation;
    /**
     * Users: the buyer's address book, for the one ownership check checkout and
     * the quote share. Optional only so unit tests can omit it.
     */
    addresses?: IAddressBook | undefined;
    /**
     * Tax: the invoice's own arithmetic, for the quote and the billing-address
     * rule. Optional only so unit tests can omit it.
     */
    tax?: ITaxEstimator | undefined;
    /** Shows what a coupon takes off in the checkout quote. */
    discounts?: IDiscountPreview | undefined;
    /**
     * Allow one order to hold several lines or units (MULTI_ITEM_CHECKOUT_ENABLED).
     * Off until packing, shipping and claims work unit by unit (phase 4).
     */
    multiItemEnabled?: boolean | undefined;
    /**
     * Media: buyer photos on a return. Optional — without a bucket a buyer
     * cannot place a physical return (it requires photos), and existing
     * photos are listed without URLs.
     */
    returnEvidence?: IReturnEvidenceMedia | undefined;

    /**
     * The provider adapter. Optional: without one the platform still records
     * orders, charges and refunds and still ingests webhooks — it just cannot
     * initiate a charge or a refund server-side, so those are completed in the
     * provider's own flow and confirmed by webhook. See the port's header.
     */
    gateway?: IPaymentGateway | undefined;

    /**
     * Stripe's webhook signing secret. **Without it the webhook route is not
     * mounted at all** — an unverified payment webhook is a way to mark any
     * order paid, so "no secret" must mean "no endpoint", not "an endpoint
     * that trusts whatever arrives".
     */
    webhookSigningSecret?: string | undefined;
    webhookToleranceSeconds?: number;
    /** How long a checkout holds a unit. Defaults to 15 minutes. */
    holdSeconds?: number;
    /**
     * Days after delivery a return may be placed (RETURN_WINDOW_DAYS).
     * Defaults to 10. The orders module is given the same number to display.
     */
    returnWindowDays?: number;
    audit?: IPaymentsAuditRecorder;
}

export interface PaymentsModule {
    /**
     * Buyer-facing: POST /checkout, POST /refunds/evidence/upload-url,
     * POST /refunds, GET /refunds/:refundId.
     */
    createBuyerRouter(requireAuth: RequestHandler): Router;
    /** Operator-facing: transactions, refund workflow, disputes, gateways. */
    createAdminRouter(requireAuth: RequestHandler): Router;
    /**
     * The provider's endpoint. Null when no signing secret is configured —
     * bootstrap mounts a clear 503 in its place rather than an open endpoint.
     */
    createWebhookRouter(): Router | null;
    /** For the scheduled sweeper that frees expired stock holds. */
    releaseExpiredReservations(now?: Date): Promise<number>;
    /**
     * Finance's `IOpenReturns`: which sold units still have a return in flight,
     * so their royalty is not paid out until the return is settled.
     */
    openReturns: OpenReturnsAdapter;
    /** Books Stripe's processing fees; `backfill` is for the one-off job. */
    gatewayFees: GatewayFeeService;
}

export function createPaymentsModule(deps: PaymentsModuleDeps): PaymentsModule {
    const logger = createModuleLogger(PAYMENTS_MODULE);
    const audit = deps.audit ?? NOOP_PAYMENTS_AUDIT;

    const paymentRepo = new PaymentRepository(deps.prisma);
    const gatewayConfigRepo = new GatewayConfigRepository(deps.prisma);
    const webhookRepo = new WebhookRepository(deps.prisma);
    const refundRepo = new RefundRepository(deps.prisma);
    const disputeRepo = new DisputeRepository(deps.prisma);

    const paymentService = new PaymentService({
        payments: paymentRepo,
        orders: deps.orders,
        finance: deps.finance,
        eventBus: deps.eventBus,
        audit,
        logger,
    });

    const checkoutService = new CheckoutService({
        orders: deps.orders,
        payments: paymentRepo,
        gatewayConfigs: gatewayConfigRepo,
        gateway: deps.gateway,
        eventBus: deps.eventBus,
        logger,
        holdSeconds: deps.holdSeconds ?? 900,
        addresses: deps.addresses,
        tax: deps.tax,
        discounts: deps.discounts,
        multiItemEnabled: deps.multiItemEnabled,
    });

    const refundService = new RefundService({
        refunds: refundRepo,
        payments: paymentRepo,
        gatewayConfigs: gatewayConfigRepo,
        orders: deps.orders,
        finance: deps.finance,
        royalties: deps.royalties,
        claims: deps.claims,
        gateway: deps.gateway,
        evidence: deps.returnEvidence,
        returnWindowDays: deps.returnWindowDays ?? DEFAULT_RETURN_WINDOW_DAYS,
        eventBus: deps.eventBus,
        audit,
        logger,
    });

    const disputeService = new DisputeService({
        disputes: disputeRepo,
        payments: paymentRepo,
        orders: deps.orders,
        finance: deps.finance,
        royalties: deps.royalties,
        eventBus: deps.eventBus,
        audit,
        logger,
    });

    const gatewayConfigService = new GatewayConfigService({
        configs: gatewayConfigRepo,
        audit,
        logger,
    });

    const gatewayFeeService = new GatewayFeeService({
        payments: paymentRepo,
        gatewayConfigs: gatewayConfigRepo,
        orders: deps.orders,
        finance: deps.finance,
        gateway: deps.gateway,
        logger,
    });

    const webhookService = deps.webhookSigningSecret
        ? new WebhookService({
            webhooks: webhookRepo,
            payments: paymentRepo,
            paymentService,
            refunds: refundService,
            disputes: disputeService,
            fees: gatewayFeeService,
            signingSecret: deps.webhookSigningSecret,
            toleranceSeconds: deps.webhookToleranceSeconds ?? 300,
            logger,
        })
        : null;

    if (!webhookService) {
        logger.warn(
            'no webhook signing secret configured — the payment webhook route will not be mounted, so no order can be settled automatically',
        );
    }

    const controller = new PaymentsController({
        checkout: checkoutService,
        payments: paymentService,
        refunds: refundService,
        disputes: disputeService,
        gatewayConfigs: gatewayConfigService,
        webhooks: webhookRepo,
        resolveAccess: deps.resolveAccess,
        resolveBuyer: deps.resolveBuyer,
    });

    return {
        openReturns: new OpenReturnsAdapter(refundRepo, deps.orders),
        gatewayFees: gatewayFeeService,
        createBuyerRouter(requireAuth) {
            const router = Router();
            router.use(requireAuth);
            const { requirePermission } = deps.guard;
            // `order:create:own` only matches when the guard knows whose record
            // this is; a checkout is always the caller's own.
            const mine = (req: Request) => ({ ownerId: deps.resolveBuyer(req) });
            const canBuy = () => requirePermission(ORDER_CREATE_CAPABILITY, { context: mine });

            // The price before paying. Read-only, so it needs no more than the
            // buyer's own `order:create` grant, but it runs a price lookup, a
            // stock probe and a tax lookup, so it is throttled per user.
            // Registered before '/checkout/:orderId/resume' ('quote' is no id).
            router.post(
                '/checkout/quote',
                canBuy(),
                createRateLimiter({
                    windowMs: QUOTE_RATE_LIMIT.windowMs,
                    max: QUOTE_RATE_LIMIT.perUser,
                    prefix: 'checkout-quote',
                    keyGenerator: (req) => `user:${deps.resolveBuyer(req) ?? 'anonymous'}`,
                }),
                controller.quoteCheckout,
            );
            // Testing a code is the brute-force surface of any coupon system: tight per-user and
            // per-IP budgets (docs/orders/discounts-design.md R10).
            router.post(
                '/coupons/validate',
                canBuy(),
                createRateLimiter({ windowMs: 60_000, max: 30, prefix: 'coupon-validate-ip' }),
                createRateLimiter({
                    windowMs: 60_000,
                    max: 10,
                    prefix: 'coupon-validate-user',
                    keyGenerator: (req) => `user:${deps.resolveBuyer(req) ?? 'anonymous'}`,
                }),
                controller.validateCoupon,
            );
            router.post(
                '/checkout',
                canBuy(),
                controller.checkout,
            );
            // Back to paying for an order the buyer already placed (same
            // order, same hold, same charge). docs/orders/buyer-orders-api.md
            router.post(
                '/checkout/:orderId/resume',
                canBuy(),
                controller.resumeCheckout,
            );
            // A buyer raising a refund on their own order needs no operator
            // grant; the service checks ownership and demands `order:refund`
            // only when the requester is not the buyer.
            //
            // A return is two steps: one upload URL per photo, then the
            // request carrying their ids. Same ownership rule on both.
            // Registered before `/refunds/:refundId` so "evidence" is never
            // read as a refund id.
            router.post('/refunds/evidence/upload-url', controller.createReturnEvidenceUpload);
            router.post('/refunds', controller.requestRefund);
            // The caller's own refund with its photos — OWN scope for a buyer.
            router.get('/refunds/:refundId', controller.getOwnRefund);

            return router;
        },

        createAdminRouter(requireAuth) {
            const router = Router();
            router.use(requireAuth);
            const { requirePermission } = deps.guard;

            const read = requirePermission(PAYMENT_READ_CAPABILITY);
            const manage = requirePermission(PAYMENT_MANAGE_CAPABILITY, { globalOnly: true });
            const refund = requirePermission(ORDER_REFUND_CAPABILITY, { globalOnly: true });
            const configure = requirePermission(PAYMENT_CONFIGURE_CAPABILITY, {
                globalOnly: true,
            });

            // Transactions
            router.get('/transactions', read, controller.listPayments);
            router.get('/transactions/:paymentId', read, controller.getPayment);
            router.post('/transactions/:paymentId/review', manage, controller.reviewPayment);

            // Refund workflow — the design document's D4-35 sequence, in order.
            router.get('/refunds', read, controller.listRefunds);
            router.get('/refunds/:refundId', read, controller.getRefund);
            router.post('/refunds/:refundId/confirm-return', refund, controller.confirmReturn);
            router.post('/refunds/:refundId/approve', refund, controller.approveRefund);
            router.post('/refunds/:refundId/reject', refund, controller.rejectRefund);
            router.post('/refunds/:refundId/process', refund, controller.processRefund);

            // Disputes
            router.get('/disputes', read, controller.listDisputes);
            router.post('/disputes', manage, controller.openDispute);
            router.get('/disputes/:disputeId', read, controller.getDispute);
            router.post('/disputes/:disputeId/evidence', manage, controller.submitEvidence);
            router.post('/disputes/:disputeId/resolve', manage, controller.resolveDispute);

            // Gateway configuration — System Admin only, by capability.
            router.get('/gateway-configs', configure, controller.listGatewayConfigs);
            router.post('/gateway-configs', configure, controller.createGatewayConfig);
            router.patch(
                '/gateway-configs/:configId',
                configure,
                controller.updateGatewayConfig,
            );

            // The replay queue.
            router.get('/webhook-events', manage, controller.listWebhookEvents);

            return router;
        },

        createWebhookRouter() {
            if (!webhookService) return null;
            const router = Router();
            const webhookController = new WebhookController(webhookService);
            router.post('/stripe', webhookController.stripe);
            return router;
        },

        releaseExpiredReservations(now = new Date()) {
            return deps.orders.releaseExpiredReservations(now);
        },
    };
}
