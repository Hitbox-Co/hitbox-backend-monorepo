import { createHash, randomUUID } from 'node:crypto';
import { Router } from 'express';
import type { Request } from 'express';
import { prisma, OrganizationType, RoleScopeType } from '@hitbox/database';
import type { Prisma } from '@hitbox/database';
import { AppError, createModuleLogger, eventBus, env } from '@hitbox/shared';
import { createAuthModule } from '@hitbox/auth';
import { createAccessControlModule } from '@hitbox/access-control';
import { createAuditModule, correlationIdOf } from '@hitbox/audit';
import { buildFinanceAccess, createFinanceModule } from '@hitbox/finance';
import type { FinanceModule } from '@hitbox/finance';
import { buildPaymentAccess, createPaymentsModule, createStripeGateway } from '@hitbox/payments';
import type { PaymentsModule } from '@hitbox/payments';
import { ReadScope, createDashboardModule, resolveAccess } from '@hitbox/dashboard';
import { createMediaModule, isPublicKey, S3ObjectStorage } from '@hitbox/media';
import { createUsersModule } from '@hitbox/users';
import { createProductsModule } from '@hitbox/products';
import { createDiscoverModule } from '@hitbox/discover';
import { createSearchModule } from '@hitbox/search';
import { createMarketplaceModule } from '@hitbox/marketplace';
import { createSocialModule } from '@hitbox/social';
import { createCollectionsModule } from '@hitbox/collections';
import { createArtistModule } from '@hitbox/artist';
import { createContentModule } from '@hitbox/content';
import { createClaimsModule } from '@hitbox/claims';
import { createDiscountsModule } from '@hitbox/discounts';
import { createMarketsModule } from '@hitbox/markets';
import { createOrganizationsModule } from '@hitbox/organizations';
import { createOrdersModule } from '@hitbox/orders';
import { createReleasesModule } from '@hitbox/releases';
import { createSkusModule, NfcVerifyService } from '@hitbox/skus';
import { createSupplyModule, VENDOR_ROLE_NAME } from '@hitbox/supply';
import {
    buildBuyerTaxAccess,
    buildTaxAccess,
    createTaxModule,
    createTaxQuoter,
    TaxConfigurationRepository,
    S3DocumentStorage,
    supplierProfilesFromEnv,
} from '@hitbox/tax';
import { createLeadsModule } from '@hitbox/leads';
import { createStripeSecrets } from './adapters/stripe-secrets';
import { createLocalKeyWrapper, localWrapAllowedInProduction } from './adapters/kms-key-wrapper';
import { createTagCipher } from './adapters/tag-cipher';
import { buildRoutes } from './routes';

export interface Bootstrapped {
    /** Mobile platform routes, mounted at /api/v1 (see app.ts). */
    apiRouter: Router;
    /**
     * Public website (lead capture) routes, mounted at /app/web/v1 — a
     * separate route namespace on this SAME server/port, not a separate app.
     * Owns its own database (@hitbox/leads); everything else in this file
     * shares the mobile platform's @hitbox/database.
     */
    leadsRouter: Router;
    /**
     * Payment provider callbacks, mounted at /webhooks/payments — outside
     * /api/v1 and on their own budget (see app.ts). A 503 router when no
     * webhook signing secret is configured: an unverified payment webhook is a
     * way to mark any order paid, so "no secret" means "no endpoint".
     */
    webhookRouter: Router;
    /**
     * The checkout sweep: frees stock holds whose checkout never completed,
     * then cancels orders left unpaid past UNPAID_ORDER_GRACE_SECONDS.
     * Idempotent and safe to run concurrently (docs/orders/checkout-sweep.md).
     */
    runCheckoutSweep(): Promise<{ releasedHolds: number; cancelledOrders: number }>;
    /**
     * The quarterly artist payout run (scripts/royalty-quarterly-payout.ts):
     * catch-up accrual for settled sales, then one batch per payee for the
     * quarter. Idempotent. Never approves or pays.
     */
    runQuarterlyPayouts(input?: { quarter?: string; dryRun?: boolean; catchUpFrom?: Date | null }): ReturnType<FinanceModule['quarterly']['run']>;
    /**
     * Books Stripe's processing fee for every settled payment that has none yet
     * (scripts/backfill-gateway-fees.ts). `dryRun` asks Stripe, writes nothing.
     */
    backfillGatewayFees(input: { dryRun: boolean }): ReturnType<PaymentsModule['gatewayFees']['backfill']>;
    /**
     * Books cost of goods for every settled order that has none yet
     * (scripts/backfill-cost-of-goods.ts). `dryRun` writes nothing.
     */
    backfillCostOfGoods(input: { dryRun: boolean }): ReturnType<FinanceModule['costOfGoods']['backfillCostOfGoods']>;
    /**
     * Subscribes the authorization cache to cross-instance invalidation
     * broadcasts. Until this runs, each process still caches locally but only
     * learns about another instance's revoke when its short L1 TTL lapses.
     */
    startCaches(): Promise<void>;
    /** Releases cache pub/sub connections on graceful shutdown. */
    stopCaches(): Promise<void>;
}

/**
 * Composition root — the ONLY place where modules learn about each other.
 * Order matters: users exposes the account-lookup port, auth consumes it,
 * then every module's router is built with auth's requireAuth middleware.
 */
export function bootstrap(): Bootstrapped {
    // Profile stats come from collections (items, progress) and social
    // (follows), both built further down. Deferred like the audit recorder:
    // only called at request time, long after bootstrap has finished.
    const usersModule = createUsersModule({
        prisma,
        eventBus,
        stats: {
            getStats: async (userId) => {
                const [shelf, follows] = await Promise.all([
                    collectionsModule.service.getStats(userId),
                    socialModule.follows.counts(userId),
                ]);
                return {
                    claimedItems: shelf.totalClaimedItems,
                    artistCollections: shelf.totalArtistCollections,
                    collectionProgress: shelf.collectionProgress,
                    ...follows,
                };
            },
            isFollowing: (viewerId, userId) => socialModule.follows.isFollowingUser(viewerId, userId),
        },
    });

    const authModule = createAuthModule({
        prisma,
        eventBus,
        accounts: usersModule.accountLookup,
    });

    // Authorization. Depends on nothing but prisma + the event bus; the
    // principal resolver is the adapter that lets it read the authenticated
    // account without importing @hitbox/auth (see §6 of the architecture doc
    // — consumer defines the port, bootstrap connects it).
    const accessControlModule = createAccessControlModule({
        prisma,
        eventBus,
        resolvePrincipalId: (req) => req.auth?.accountId,
        // Staff provisioning: access-control decides who gets which role, auth
        // owns Clerk and does the emailing. Consumer declares the port, provider
        // writes the adapter — see docs/authorization/admin-provisioning.md.
        identityInvitations: authModule.invitations,
        invitationTtlHours: env.ADMIN_INVITATION_TTL_HOURS,
        // An artist invited without a brand still needs an organization: the
        // ARTIST role's capabilities are organization-scoped, and an assignment
        // with no organization satisfies none of them. A self-releasing artist
        // is an organization of one, which is what ARTIST_INDIVIDUAL is for.
        soloOrganizations: { ensureForArtist: (input) => ensureSoloOrganization(prisma, input) },
    });

    // The dashboard reads the caller's grants through the guard's own
    // per-request memo — one permission load serves a dozen section checks.
    const dashboardModule = createDashboardModule({
        prisma,
        resolvePrincipal: (req) => accessControlModule.guard.describePrincipal(req),
    });

    // Media needs a bucket. Without one the routes are not mounted at all
    // rather than mounted-but-broken: an upload endpoint that 500s after
    // creating a MediaAsset row leaves orphaned registry entries behind.
    //
    // No `scanPipeline` and no `scanCallback` — this deployment runs no
    // scanner and no SQS queue, so assets are created SKIPPED and are
    // servable immediately, and POST /scan-result is not mounted. See
    // docs/media/s3-configuration.md §8.
    const objectStorage = env.MEDIA_S3_BUCKET
        ? new S3ObjectStorage({
            bucket: env.MEDIA_S3_BUCKET,
            // ap-south-1 in production. The fallback only keeps a
            // half-configured local deploy from crashing at boot — a
            // wrong region makes presigned URLs fail at S3, not here.
            region: env.MEDIA_S3_REGION ?? 'us-east-1',
            endpoint: env.MEDIA_S3_ENDPOINT,
            forcePathStyle: Boolean(env.MEDIA_S3_ENDPOINT),
            publicBaseUrl: env.MEDIA_S3_PUBLIC_BASE_URL,
        })
        : null;

    /**
     * Products' IMediaUrlResolver port. The catalog stores image *keys*
     * (`ProductImage → MediaAsset.storageRef`) and needs URLs to render; only
     * this adapter knows the bucket and which prefixes are public.
     *
     * `isPublicKey` is the gate: a private key returns null rather than a URL
     * that would 403, because a public catalog feed cannot sign a GET. Product
     * images live under `drop-images/`, so in practice this always resolves.
     */
    const mediaUrls = objectStorage
        ? { publicUrl: (ref: string) => (isPublicKey(ref) ? objectStorage.publicUrl(ref) : null) }
        : undefined;

    const mediaModule = env.MEDIA_S3_BUCKET && objectStorage
        ? createMediaModule({
            prisma,
            guard: accessControlModule.guard,
            storage: objectStorage,
            bucket: env.MEDIA_S3_BUCKET,
            resolveCaller: async (req: Request) => {
                const principal = await accessControlModule.guard.describePrincipal(req);
                const orgIds = [
                    ...new Set(
                        principal.roles
                            .map((role) => role.organizationId)
                            .filter((id): id is string => id !== null),
                    ),
                ];
                // A caller holding the capability globally is unrestricted;
                // otherwise they are confined to their own organizations.
                const global = principal.permissions.includes(
                    'assets-documents-upload:manage:global',
                );
                return { userId: principal.userId, organizationIds: global ? null : orgIds };
            },
        })
        : null;

    /**
     * Serialized units. Built BEFORE products because products consumes its
     * minting port — the consumer is constructed with the provider in hand,
     * which is what keeps the dependency one-directional.
     *
     * `resolvePrincipal` is the adapter that lets skus read the caller's
     * grants without importing the authorization module: it decides how much
     * of a unit to reveal from those grants alone, never from the request.
     */
    const skusModule = createSkusModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        resolvePrincipal: (req) => accessControlModule.guard.describePrincipal(req),
        /**
         * An edition may not be minted until the drop's owner has approved it
         * — a unit created for a drop the artist may yet reject is inventory
         * referring to something nobody will ship.
         *
         * Same adapter the catalog uses to gate publication, and the same
         * deferred-lambda arrangement: `releasesModule` is constructed further
         * down, and this closure only runs per request.
         */
        releaseGate: {
            describeLatest: (productId: string) =>
                releasesModule.releaseGate.describeLatest(productId),
        },
        /**
         * The drop type's variant rules — a REQUIRED-variant drop cannot mint
         * a unit without a variant, a capped variant stops at its cap.
         * Products owns drop types; deferred lambda because `productsModule`
         * is constructed further down.
         */
        variantPolicy: {
            checkMint: (input: { productId: string; variantId: string | null; count: number }) =>
                productsModule.variantPolicy.checkMint(input),
        },
        /**
         * Every unit is born with its MINT ledger record, written inside the
         * minting transaction. Claims owns BlockchainLedger; deferred lambda
         * because `claimsModule` is constructed further down.
         */
        mintLedger: {
            recordMintWithin: (tx, input) => claimsModule.mintLedger.recordMintWithin(tx, input),
        },
        /**
         * Every chip added to a unit gets the NfcTag and keys a tap is verified
         * against, written by supply (which owns them) inside skus' transaction.
         * Deferred lambdas: `supplyModule` is constructed further down.
         */
        chipRegistry: {
            attachWithin: (tx, input) => supplyModule.chips.attachWithin(tx, input),
            addKeysManyWithin: (tx, input) => supplyModule.chips.addKeysManyWithin(tx, input),
            revokeWithin: (tx, input) => supplyModule.chips.revokeWithin(tx, input),
        },
        // Adapted onto the real recorder, which is constructed further down —
        // the lambda closes over it and only runs per request, so the order of
        // the two `const`s here does not matter. Same arrangement as releases.
        audit: {
            record: (input: {
                eventType: string;
                actorId: string;
                organizationId: string | null;
                skuId: string | null;
                result: 'SUCCESS' | 'DENIED';
                correlationId: string;
                before?: Record<string, unknown> | undefined;
                after?: Record<string, unknown> | undefined;
                metadata?: Record<string, unknown> | undefined;
            }) =>
                auditModule.recorder.record({
                    eventType: input.eventType,
                    actor: { type: 'HITBOX_ADMIN', id: input.actorId },
                    result: input.result,
                    organizationId: input.organizationId,
                    resource: { type: 'Sku', id: input.skuId },
                    // Cast at the boundary: the port speaks plain records so
                    // skus never imports Prisma's JSON types, and everything it
                    // puts in them is JSON-serialisable by construction.
                    ...(input.before ? { beforeState: input.before as Prisma.InputJsonValue } : {}),
                    ...(input.after ? { afterState: input.after as Prisma.InputJsonValue } : {}),
                    correlationId: input.correlationId,
                    metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
                }),
        },
    });

    /**
     * Markets. Built BEFORE products because products consumes its lookup
     * port: a `ProductPrice` names a market and inherits that market's
     * settlement currency, so the catalog cannot validate a price without it.
     */
    const marketsModule = createMarketsModule({
        prisma,
        guard: accessControlModule.guard,
    });

    const productsModule = createProductsModule({
        prisma,
        eventBus,
        mediaUrls,
        guard: accessControlModule.guard,
        // The admin detail screen hides claim status from artists; it decides
        // that from the caller's grants, read through this adapter.
        resolvePrincipal: (req) => accessControlModule.guard.describePrincipal(req),
        skuMinting: skusModule.minting,
        // Media owns MediaAsset, so media answers "is this a real, live,
        // public-prefix image?" before products joins a gallery row to it.
        // Undefined on a deploy with no bucket — image attachment is then
        // refused with a clear error instead of writing unvalidated joins.
        mediaAssets: mediaModule?.assets,
        // Markets owns Market, so markets answers "does this market exist, is
        // it live, and what currency does it settle in?" before the catalog
        // writes a price against it.
        markets: marketsModule.markets,
        /**
         * Releases owns ReleaseApproval, so releases answers "has this drop
         * cleared review?" before the catalog takes it live. Without this,
         * publishing is refused rather than allowed — see the port's own note.
         *
         * Wrapped in a lambda because `releasesModule` is constructed further
         * down: the closure only runs per request, so declaration order here
         * does not matter. Same arrangement as the audit adapters below.
         */
        releaseGate: {
            describeLatest: (productId: string) =>
                releasesModule.releaseGate.describeLatest(productId),
            // Pure and synchronous — asked mid-create, when there is no drop
            // row to look up yet, to refuse a `skus` block on a drop that will
            // need its owner's approval first.
            requiresApproval: (ownership: {
                artistId: string | null;
                organizationId: string | null;
            }) => releasesModule.releaseGate.requiresApproval(ownership),
        },
        audit: {
            record: (input: {
                eventType: string;
                actorId: string;
                organizationId: string | null;
                productId: string;
                result: 'SUCCESS' | 'DENIED';
                correlationId: string;
                before?: Record<string, unknown> | undefined;
                after?: Record<string, unknown> | undefined;
                metadata?: Record<string, unknown> | undefined;
            }) =>
                auditModule.recorder.record({
                    eventType: input.eventType,
                    actor: { type: 'HITBOX_ADMIN', id: input.actorId },
                    result: input.result,
                    organizationId: input.organizationId,
                    resource: { type: 'Drop', id: input.productId },
                    ...(input.before ? { beforeState: input.before as Prisma.InputJsonValue } : {}),
                    ...(input.after ? { afterState: input.after as Prisma.InputJsonValue } : {}),
                    correlationId: input.correlationId,
                    metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
                }),
        },
    });

    /**
     * What an admin caller may see, derived from their own grants.
     *
     * Shared by orders and releases because both answer the same three
     * questions: which organizations do you reach, may you see money, may you
     * see buyers. Resolved here — never from the request — so a client cannot
     * widen its own view by sending an organizationId.
     */
    const adminView = async (req: Request) => {
        const principal = await accessControlModule.guard.describePrincipal(req);
        const has = (prefix: string) =>
            principal.permissions.some((key) => key.startsWith(prefix));
        const global = principal.permissions.some((key) => key.endsWith(':global'));
        const orgIds = [
            ...new Set(
                principal.roles
                    .map((role) => role.organizationId)
                    .filter((id): id is string => id !== null),
            ),
        ];
        return {
            userId: principal.userId,
            organizationIds: global ? null : orgIds,
            canSeeMoney: has('payment-royalty:'),
            canSeeBuyer: has('buyer-profile:'),
            // Drives `money.canRequestRefund` on the order detail; the payments
            // module enforces the same grant when the refund is actually raised.
            canRefund: principal.permissions.includes('order:refund:global'),
            canOverride: principal.permissions.includes('release-approval:override:global'),
        };
    };

    /**
     * The release caller — `adminView` plus the two facts the approval
     * authority rule needs and the read scope deliberately loses.
     *
     * `organizationIds` above collapses to `null` for anyone holding a global
     * grant, which is right for *reading* and wrong for *approving*: a HitBox
     * administrator reaches every brand's queue and is a member of no brand.
     * `memberOrganizationIds` is the unwidened list, and `artistId` is the
     * artist record this account backs — the two things that decide whether
     * the caller is the party entitled to sign a drop off.
     */
    const releaseView = async (req: Request) => {
        const base = await adminView(req);
        const principal = await accessControlModule.guard.describePrincipal(req);
        const memberOrganizationIds = [
            ...new Set(
                principal.roles
                    .map((role) => role.organizationId)
                    .filter((id): id is string => id !== null),
            ),
        ];
        const artist = await prisma.artist.findUnique({
            where: { userId: principal.userId },
            select: { id: true },
        });

        return {
            ...base,
            correlationId: correlationIdOf(req as Request & { correlationId?: string }),
            actor: {
                userId: principal.userId,
                memberOrganizationIds,
                artistId: artist?.id ?? null,
                canDecide: principal.permissions.some((key) =>
                    key.startsWith('release-approval:'),
                ),
                canOverride: base.canOverride,
            },
        };
    };


    // One tax quoter for both checkout paths: payments' price quote, and orders'
    // freezing of each line's tax onto the order. Built from the tax repository
    // alone because the full tax module is constructed after both.
    const taxQuoter = createTaxQuoter({ configurations: new TaxConfigurationRepository(prisma) });

    // Coupons and automatic offers (docs/orders/discounts-design.md). Built before orders and
    // payments because both consume it through their own ports: orders prices and reserves with
    // it, payments previews with it. The audit recorder is deferred like orders' own.
    const discountsModule = createDiscountsModule({
        prisma,
        guard: accessControlModule.guard,
        audit: { record: (input) => auditModule.recorder.record(input as never) },
        resolveCaller: adminView,
        resolveBuyer: (req: Request) => req.auth?.accountId as string,
    });

    const ordersModule = createOrdersModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        resolveCaller: adminView,
        unpaidOrderGraceSeconds: env.UNPAID_ORDER_GRACE_SECONDS,
        // Deferred: the audit module is built further down. Only called at
        // request time, long after bootstrap has finished.
        audit: { record: (input, options) => auditModule.recorder.record(input, options) },
        mediaUrls,
        resolveBuyer: (req: Request) => req.auth?.accountId as string,
        // Same number payments enforces, so the screens never disagree with it.
        returnWindowDays: env.RETURN_WINDOW_DAYS,
        // The mobile cart's cards and availability (docs/mobile-app/cart-api.md).
        cartCatalog: productsModule.cards,
        // Each order line's tax is frozen at checkout (docs/orders/multi-item-orders.md).
        lineTax: taxQuoter,
        // Prices coupons and keeps a coupon reservation in step with the order.
        discounts: discountsModule.pricing,
    });

    /**
     * Releases' audit port, adapted onto the real recorder.
     *
     * `record` rather than `emit`: an approval whose audit write failed is an
     * approval nobody can account for, and the compliance trail is most of the
     * point of this workflow.
     */
    const releaseAudit = {
        record: (input: {
            eventType: string;
            actorId: string;
            actorType: 'ARTIST' | 'BRAND_EMPLOYEE' | 'HITBOX_ADMIN';
            organizationId: string | null;
            approvalId: string;
            productId: string;
            result: 'SUCCESS' | 'DENIED';
            correlationId: string;
            before?: Record<string, unknown> | undefined;
            after?: Record<string, unknown> | undefined;
            metadata?: Record<string, unknown> | undefined;
        }) =>
            auditModule.recorder.record({
                eventType: input.eventType,
                actor: { type: input.actorType, id: input.actorId },
                result: input.result,
                organizationId: input.organizationId,
                resource: { type: 'ReleaseApproval', id: input.approvalId },
                // Cast at the boundary: the port speaks plain records so
                // releases never imports Prisma's JSON types, and everything
                // it puts in them is JSON-serialisable by construction.
                ...(input.before ? { beforeState: input.before as Prisma.InputJsonValue } : {}),
                ...(input.after ? { afterState: input.after as Prisma.InputJsonValue } : {}),
                correlationId: input.correlationId,
                metadata: {
                    productId: input.productId,
                    ...(input.metadata ?? {}),
                } as Prisma.InputJsonValue,
            }),
    };

    const releasesModule = createReleasesModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        resolveCaller: releaseView,
        audit: releaseAudit,
        // A drop whose type requires variants must have one before review.
        variantPolicy: productsModule.variantPolicy,
    });

    const discoverModule = createDiscoverModule({
        catalog: productsModule.discovery,
        optionalAuth: authModule.optionalAuth,
    });

    // One search box: products + artists via discover's port (products),
    // collectors via search's own port (users).
    const searchModule = createSearchModule({
        catalog: productsModule.discovery,
        users: usersModule.search,
        optionalAuth: authModule.optionalAuth,
    });

    // Wishlist (WishlistItem is social's table); cards come from products.
    const socialModule = createSocialModule({
        prisma,
        catalog: productsModule.cards,
    });

    const marketplaceModule = createMarketplaceModule({
        catalog: productsModule.listings,
        optionalAuth: authModule.optionalAuth,
    });

    /**
     * Collection rewards: exclusive content (video, music, GIFs, images) an
     * artist attaches to a collection, unlocked by a buyer who collects every
     * released drop of it. Built before artist, which manages rewards through
     * it; subscribes to claims to grant and revoke. Media holds the files.
     * docs/content/collection-rewards.md.
     */
    const contentModule = createContentModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        resolveUserId: (req: Request) => req.auth?.accountId,
        media: mediaModule?.exclusiveContent,
        // Deferred: the audit module is built further down. Staff moderation
        // of rewards is recorded through it; only called at request time.
        audit: { record: (input, options) => auditModule.recorder.record(input, options) },
    });

    // Artist provides ArtistCollection capacity; collections consumes it for
    // the buyer collection-progress stat.
    const artistModule = createArtistModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        // Artist self-service: "which artist" is always the caller's own.
        resolveUserId: (req: Request) => req.auth?.accountId,
        // Media owns MediaAsset and the bucket; undefined on a deploy with no
        // bucket, in which case avatar/cover uploads are refused clearly.
        images: mediaModule?.profileImages,
        // Products owns Drop; artists file their own active drops into their
        // collections through its adapter. docs/artist-collection/.
        drops: productsModule.collectionMembership,
        // The content module owns collection rewards; the artist panel
        // manages its own collections' rewards through it.
        rewards: contentModule.collectionRewards,
        // ...and drop content: regular content for every owner of a drop,
        // exclusive tiers for specific units. docs/content/drop-content.md.
        dropContent: contentModule.dropContent,
        // Deferred: the audit module is built further down. Only called at
        // request time, long after bootstrap has finished.
        audit: { record: (input, options) => auditModule.recorder.record(input, options) },
        // Staff artist screens: sales, royalties, payouts, tax, claims and
        // followers come from the reporting read model — those tables belong
        // to other modules. docs/artist/artist-admin-api.md.
        insights: dashboardModule.artistInsights,
        // Money on those screens needs payment-royalty:read platform-wide, the
        // dashboard's rule — the routes themselves are global-only.
        canSeeMoney: async (req: Request) =>
            resolveAccess(
                await accessControlModule.guard.describePrincipal(req),
                'payment-royalty',
            )?.scope === ReadScope.GLOBAL,
    });

    // The organization directory — read-only, and the other half of the drop
    // form's owner pickers.
    const organizationsModule = createOrganizationsModule({
        prisma,
        guard: accessControlModule.guard,
    });

    /**
     * The physical supply chain — vendors, consignments and the chip
     * inventory. Upstream of skus: a `Sku` is a serialized item, an `NfcTag`
     * is the chip in it, and a `SupplyBatch` is where both came from.
     *
     * The cipher is built here rather than inside the module because the key
     * belongs to the deployment. Undefined on a deploy with no key configured,
     * and chip registration then answers 503 instead of writing rows under an
     * improvised key that no real tap would ever match.
     */
    // One cipher for the deployment: supply registers chips with it and
    // claims resolves taps with the same hash.
    const tagCipher = createTagCipher(env);

    // Batch-key wrapper. Only the local stand-in exists so far, and it refuses
    // to run in production, so it is not even constructed there: key creation
    // then answers 503 until a cloud KMS wrapper is configured.
    //
    // A host with no cloud KMS can opt in with NFC_ALLOW_LOCAL_WRAP_IN_PRODUCTION=true,
    // which runs the local wrapper in production. Weaker (the wrapping key sits in
    // an environment variable next to the database), so it is explicit and loud.
    const optedIntoLocalWrap = env.NODE_ENV === 'production' && localWrapAllowedInProduction(env);
    const keyWrapper =
        env.NODE_ENV === 'production' && !optedIntoLocalWrap ? undefined : createLocalKeyWrapper(env);
    if (optedIntoLocalWrap) {
        const nfcLogger = createModuleLogger('nfc-keys');
        if (keyWrapper) {
            nfcLogger.warn(
                'chip keys are wrapped with the LOCAL key wrapper in production (NFC_ALLOW_LOCAL_WRAP_IN_PRODUCTION=true): ' +
                'anyone who can read this deployment\'s environment variables can unwrap every chip key. Move to a cloud KMS when one is available.',
            );
        } else {
            nfcLogger.error(
                'NFC_ALLOW_LOCAL_WRAP_IN_PRODUCTION=true but NFC_LOCAL_WRAP_KEY is not set: chip registration will answer 503.',
            );
        }
    }
    const kmsKeyRef = env.NFC_KMS_KEY_REF ?? (keyWrapper ? 'local-dev' : undefined);

    const supplyModule = createSupplyModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        resolvePrincipal: (req) => accessControlModule.guard.describePrincipal(req),
        resolveUserId: (req: Request) => req.auth?.accountId,
        tagCipher,
        keyWrapper,
        kmsKeyRef,
        /**
         * ACCEPTED consignment → sellable units: skus' minting core, inside the
         * accept transaction, so serials, the drop's totalSupply cap and each
         * unit's MINT ledger row are skus' own. docs/vendor/vendor-onboarding-flow.md.
         */
        stockMinter: {
            // Release approval + variant rules + variant caps — the same checks
            // the admin mint endpoint runs, so supply cannot mint around them.
            assertMintable: (input) => skusModule.minting.assertMintAllowed(input),
            mintBound: (tx, input) =>
                skusModule.minting.mintWithin(tx, {
                    productId: input.productId,
                    groupCode: input.groupCode,
                    totalSupply: input.totalSupply,
                    count: input.nfcTagIds.length,
                    variantId: input.variantId,
                    nfcTagIds: input.nfcTagIds,
                    vendorId: input.vendorId,
                    supplyBatchId: input.supplyBatchId,
                    provisioningBatchId: input.provisioningBatchId,
                    actorId: input.actorId,
                }),
        },
        /**
         * Vendor portal sign-up is the ordinary staff invitation for the VENDOR
         * role — identity-provider email, password set at sign-up, role granted
         * on `users.account.provisioned`. Supply writes the VendorMember row
         * that says which vendor the account acts for.
         * docs/vendor/vendor-onboarding-flow.md.
         */
        vendorInvitations: {
            invite: async ({ email, invitedById, inviterPermissions }) => {
                const role = await prisma.role.findUnique({
                    where: { name: VENDOR_ROLE_NAME },
                    select: { id: true },
                });
                if (!role) {
                    throw new AppError(
                        `The ${VENDOR_ROLE_NAME} role is not seeded. Run pnpm db:seed:authz.`,
                        503,
                        'SUPPLY_VENDOR_INVITATIONS_UNAVAILABLE',
                    );
                }
                const result = await accessControlModule.invitations.invite({
                    dto: { email, roleId: role.id, scopeType: RoleScopeType.OWN },
                    invitedById,
                    inviterPermissions,
                });
                return {
                    invitationId: result.invitation.id,
                    userId: result.invitation.acceptedUserId,
                    outcome: result.outcome,
                    expiresAt: result.invitation.expiresAt,
                };
            },
            revoke: async ({ invitationId, revokedById, reason }) => {
                await accessControlModule.invitations.revoke({ id: invitationId, revokedById, reason });
            },
        },
        // Same adapter arrangement as skus and releases: the lambda closes over
        // the recorder and only runs per request, so construction order here
        // does not matter.
        audit: {
            record: (input: {
                eventType: string;
                actorId: string;
                organizationId: string | null;
                actorType?: 'HITBOX_ADMIN' | 'VENDOR' | undefined;
                resourceType: 'Vendor' | 'VendorMember' | 'VendorDropAssignment' | 'SupplyBatch' | 'NfcTag';
                resourceId: string | null;
                result: 'SUCCESS' | 'DENIED';
                correlationId: string;
                before?: Record<string, unknown> | undefined;
                after?: Record<string, unknown> | undefined;
                metadata?: Record<string, unknown> | undefined;
            }) =>
                auditModule.recorder.record({
                    eventType: input.eventType,
                    actor: { type: input.actorType ?? 'HITBOX_ADMIN', id: input.actorId },
                    result: input.result,
                    organizationId: input.organizationId,
                    resource: { type: input.resourceType, id: input.resourceId },
                    // Cast at the boundary: the port speaks plain records so
                    // supply never imports Prisma's JSON types, and everything
                    // it puts in them is JSON-serialisable by construction.
                    ...(input.before ? { beforeState: input.before as Prisma.InputJsonValue } : {}),
                    ...(input.after ? { afterState: input.after as Prisma.InputJsonValue } : {}),
                    correlationId: input.correlationId,
                    metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
                }),
        },
    });

    const collectionsModule = createCollectionsModule({
        prisma,
        artistStats: artistModule.collectionStats,
        mediaUrls,
        dropCards: productsModule.cards,
    });

    // NFC authenticity domain: single-tap claim, verify a tag, and read the
    // provenance ledger. Owns ProductClaim + BlockchainLedger.
    const claimsModule = createClaimsModule({
        prisma,
        eventBus,
        mediaUrls,
        tagUidHash: tagCipher ? (uid: string) => tagCipher.hash(uid) : undefined,
        // Tap-URL verification needs the chip-UID hash AND a key wrapper. Without
        // both the tap routes answer 503 rather than pretend to verify.
        tapVerifier:
            tagCipher && keyWrapper
                ? new NfcVerifyService({
                    prisma,
                    keyWrapper,
                    tagUidHash: (uid: string) => tagCipher.hash(uid),
                    logger: createModuleLogger('nfc-verify'),
                })
                : undefined,
        legacyTagIdRoutes: env.CLAIMS_LEGACY_TAG_ROUTES !== 'false',
    });
    const claimsRouters = claimsModule.createRouters(authModule.requireAuth);

    // ── Money ───────────────────────────────────────────────────────────────
    //
    // Four modules, one direction of dependency:
    //
    //     payments ──▶ orders     (place, settle, cancel, refund an order)
    //     payments ──▶ finance    (book the sale / refund / chargeback,
    //                              reverse the artist's royalty)
    //     payments ──▶ claims     (revoke ownership on a refund)
    //     finance  ──▶ orders     (what was this unit sold for, and what did
    //                              it cost — via IOrderRevenueSource)
    //     finance  ◀── claims     (by EVENT: accrue when a tag is tapped)
    //
    // Nothing points back. Checkout lives in payments rather than orders for
    // exactly that reason — see docs/finance/module-boundaries.md.

    /**
     * The compliance trail. Its `recorder` port is what every module writes
     * through; its read API is mounted at /admin/audit (routes.ts), gated on
     * `audit-log:*` — held platform-wide by HITBOX_SYSTEM_ADMIN only.
     * docs/audit/audit-logging.md §6.
     */
    const auditModule = createAuditModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        resolveReader: async (req: Request) => {
            const principal = await accessControlModule.guard.describePrincipal(req);
            const orgId = principal.roles
                .map((role) => role.organizationId)
                .find((id): id is string => id !== null);
            const global = principal.permissions.includes('audit-log:read:global');
            // GLOBAL only for a platform-wide grant. An organization-scoped
            // reader with no organization used to fall through to GLOBAL here —
            // unreachable while the read API was unmounted, a cross-tenant
            // read once it is — so that case is now refused instead.
            if (!global && !orgId) {
                throw AppError.forbidden(
                    'Your audit access is limited to an organization, and you are not assigned to one.',
                    'AUTHZ_FORBIDDEN',
                );
            }
            return {
                actor: { type: 'HITBOX_EMPLOYEE' as const, id: principal.userId },
                scope: global
                    ? ({ kind: 'GLOBAL' } as const)
                    : ({ kind: 'ORGANIZATION', organizationId: orgId! } as const),
                correlationId: correlationIdOf(req as Request & { correlationId?: string }),
            };
        },
    });

    /**
     * Finance. Accrues the artist's royalty at the sale, on
     * `payments.payment.succeeded` (the subscription is inside the factory),
     * reading the units sold through orders' adapter, never through the Order
     * table. Payments is built after finance (it needs finance's ports), so the
     * open-returns port is a late-bound call into payments' adapter.
     */
    let openReturns: PaymentsModule['openReturns'] | null = null;
    const financeModule = createFinanceModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        audit: auditModule.recorder,
        orderRevenue: ordersModule.revenue,
        openReturns: {
            heldUnits: (orderIds) =>
                openReturns
                    ? openReturns.heldUnits(orderIds)
                    : Promise.resolve({ orderIds: [], unitIds: [] }),
        },
        resolveAccess: async (req: Request) =>
            buildFinanceAccess(await accessControlModule.guard.describePrincipal(req)),
    });

    /**
     * Payments. The Stripe adapter is wired when a Stripe secret key is present
     * (STRIPE_SECRET_KEY, or STRIPE_SECRET_KEY_<NAME> for an org on its own
     * account — see adapters/stripe-secrets.ts). With it, checkout creates the
     * PaymentIntent and refund `/process` issues the refund in Stripe itself.
     *
     * Without a key nothing changes from before: the platform records the order
     * and the pending charge, the buyer pays through the provider's own flow,
     * and refunds are issued in the dashboard with their reference supplied to
     * `/process`. Either way the *webhook* is what settles an order — the only
     * statement about money this system treats as authoritative.
     *
     * Without STRIPE_WEBHOOK_SECRET the webhook route is not mounted at all.
     */
    const paymentsLogger = createModuleLogger('payments');
    const stripeSecrets = createStripeSecrets(env, process.env, (message) => paymentsLogger.warn(message));
    const paymentGateway = stripeSecrets.configured
        ? createStripeGateway({ resolveSecretKey: stripeSecrets.resolve })
        : undefined;
    paymentsLogger.info(
        { gateway: paymentGateway ? 'STRIPE' : null },
        paymentGateway
            ? 'Stripe adapter wired — checkout and refund processing call Stripe'
            : 'no payment gateway adapter — refunds need a gatewayRefundId from the dashboard',
    );
    const paymentsModule = createPaymentsModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        audit: auditModule.recorder,
        orders: ordersModule.ledger,
        finance: financeModule.postings,
        royalties: financeModule.royaltyReversal,
        claims: claimsModule.revocation,
        // Media owns MediaAsset and the bucket; undefined with no bucket, in
        // which case a buyer cannot place a physical return (photos required).
        returnEvidence: mediaModule?.returnEvidence,
        gateway: paymentGateway,
        // Checkout and the quote share one address ownership check (users) and
        // the invoice's own tax arithmetic (tax). The quoter is built from the
        // tax repository alone: the full tax module subscribes to payments'
        // events and is constructed after it.
        addresses: usersModule.addresses,
        tax: taxQuoter,
        // What a coupon takes off, in the checkout quote and /coupons/validate.
        discounts: discountsModule.pricing,
        webhookSigningSecret: env.STRIPE_WEBHOOK_SECRET,
        webhookToleranceSeconds: env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
        holdSeconds: env.INVENTORY_HOLD_SECONDS,
        multiItemEnabled: env.MULTI_ITEM_CHECKOUT_ENABLED,
        returnWindowDays: env.RETURN_WINDOW_DAYS,
        resolveAccess: async (req: Request) =>
            buildPaymentAccess(await accessControlModule.guard.describePrincipal(req)),
        // requireAuth has already run on every route that uses this, so
        // `req.auth` is present; the non-null assertion is the same one the
        // access-control principal resolver makes one line above.
        resolveBuyer: (req: Request) => req.auth?.accountId as string,
    });
    openReturns = paymentsModule.openReturns;

    /**
     * Tax & invoicing. Built after finance and orders because it consumes both
     * — the order behind an invoice, and the payout behind a Form 16A /
     * 1099-NEC — and after artist for the "which artist is this user" lookup.
     *
     * It subscribes to `payments.order.settled` inside the factory: tax is due
     * on the supply, so the invoice is issued when the order settles, NOT when
     * the item is claimed. That is the one place it deliberately differs from
     * finance's accrual trigger — see docs/tax/invoice-generation.md §2.
     *
     * Storage is its own `S3DocumentStorage` against the same bucket, not the
     * media module's adapter: media presigns PUT URLs for a browser to upload
     * through, and an invoice is produced by the server and must never be
     * writable by a client. Null on a deploy with no bucket — invoices are
     * still issued and every figure still recorded, and only the document
     * routes report storage unavailable.
     */
    const taxDocumentStorage = env.MEDIA_S3_BUCKET
        ? new S3DocumentStorage({
            bucket: env.MEDIA_S3_BUCKET,
            region: env.MEDIA_S3_REGION ?? 'us-east-1',
            endpoint: env.MEDIA_S3_ENDPOINT,
            forcePathStyle: Boolean(env.MEDIA_S3_ENDPOINT),
            kmsKeyId: env.TAX_S3_KMS_KEY_ID,
        })
        : null;

    const taxModule = createTaxModule({
        prisma,
        eventBus,
        guard: accessControlModule.guard,
        audit: auditModule.recorder,
        orders: ordersModule.invoicing,
        payouts: financeModule.payoutReporting,
        artists: artistModule.ownership,
        storage: taxDocumentStorage,
        suppliers: supplierProfilesFromEnv(process.env),
        logoPath: env.TAX_INVOICE_LOGO_PATH,
        resolveAccess: async (req: Request) =>
            buildTaxAccess(await accessControlModule.guard.describePrincipal(req)),
        // Always BUYER scope, even for a caller who also holds
        // payment-royalty:read:global — the buyer surface's contract is "your
        // own receipts", and a wider grant must not change what it returns.
        resolveBuyerAccess: async (req: Request) =>
            buildBuyerTaxAccess(await accessControlModule.guard.describePrincipal(req)),
    });

    const apiRouter = buildRoutes({
        auth: authModule.router,
        users: usersModule.createRouter(authModule.requireAuth, authModule.optionalAuth),
        products: productsModule.createRouter(authModule.requireAuth),
        discover: discoverModule.router,
        search: searchModule.router,
        marketplace: marketplaceModule.router,
        wishlist: socialModule.createWishlistRouter(authModule.requireAuth),
        follows: socialModule.createFollowsRouter(authModule.requireAuth, authModule.optionalAuth),
        cart: ordersModule.createCartRouter(authModule.requireAuth),
        collections: collectionsModule.createRouter(authModule.requireAuth, authModule.optionalAuth),
        claims: claimsRouters.claims,
        claim: claimsRouters.claim,
        verify: claimsRouters.verify,
        ledger: claimsRouters.ledger,
        authz: accessControlModule.createSelfRouter(authModule.requireAuth),
        adminAuthz: accessControlModule.createAdminRouter(authModule.requireAuth),
        adminDashboard: dashboardModule.createRouter(authModule.requireAuth),
        adminMedia: mediaModule
            ? mediaModule.createRouter(authModule.requireAuth)
            : mediaUnavailableRouter(),
        adminMarkets: marketsModule.createRouter(authModule.requireAuth),
        markets: marketsModule.createPublicRouter(),
        adminOrders: ordersModule.createRouter(authModule.requireAuth),
        adminDiscounts: discountsModule.createRouter(authModule.requireAuth),
        cartCoupon: discountsModule.createCartCouponRouter(authModule.requireAuth),
        coupons: discountsModule.createCouponsRouter(authModule.requireAuth),
        orders: ordersModule.createBuyerRouter(authModule.requireAuth),
        adminReleases: releasesModule.createRouter(authModule.requireAuth),
        adminProducts: productsModule.createAdminRouter(authModule.requireAuth),
        artistSelf: artistModule.createSelfRouter(authModule.requireAuth),
        rewards: contentModule.createBuyerRouter(authModule.requireAuth),
        adminRewards: contentModule.createAdminRouter(authModule.requireAuth),
        adminDropTypes: productsModule.createDropTypesRouter(authModule.requireAuth),
        adminProductSkus: skusModule.createProductRouter(authModule.requireAuth),
        adminSkus: skusModule.createRouter(authModule.requireAuth),
        adminOrganizations: organizationsModule.createRouter(authModule.requireAuth),
        adminSupply: supplyModule.createRouter(authModule.requireAuth),
        vendor: supplyModule.createVendorRouter(authModule.requireAuth),
        adminArtists: artistModule.createAdminRouter(authModule.requireAuth),
        adminArtistCollections: artistModule.createCollectionsAdminRouter(authModule.requireAuth),
        adminAudit: auditModule.createAdminRouter(authModule.requireAuth),
        payments: paymentsModule.createBuyerRouter(authModule.requireAuth),
        adminPayments: paymentsModule.createAdminRouter(authModule.requireAuth),
        adminFinance: financeModule.createRouter(authModule.requireAuth),
        tax: taxModule.createBuyerRouter(authModule.requireAuth),
        adminTax: taxModule.createAdminRouter(authModule.requireAuth),
    });

    // Public website (hitboxcollectibles.com) — its own database, no
    // dependency on anything above. See docs/repo-structure.md.
    const leadsModule = createLeadsModule();

    return {
        apiRouter,
        leadsRouter: leadsModule.router,
        webhookRouter: paymentsModule.createWebhookRouter() ?? webhooksUnavailableRouter(),
        runCheckoutSweep: () => ordersModule.runCheckoutSweep(),
        /** The quarterly artist payout run: catch-up accrual, then the quarter's batches. */
        runQuarterlyPayouts: (input?: { quarter?: string; dryRun?: boolean; catchUpFrom?: Date | null }) =>
            financeModule.quarterly.run(input),
        backfillGatewayFees: (input: { dryRun: boolean }) => paymentsModule.gatewayFees.backfill(input),
        backfillCostOfGoods: (input: { dryRun: boolean }) => financeModule.costOfGoods.backfillCostOfGoods(input),
        startCaches: () => accessControlModule.startCache(),
        stopCaches: () => accessControlModule.stopCache(),
    };
}

/**
 * Stands in for the payment webhook route when no signing secret is
 * configured.
 *
 * The distinction this preserves is worth the extra router: a 503 says "this
 * deployment cannot verify payment callbacks", while an unmounted route would
 * 404 and look to the provider — and to whoever is debugging — exactly like a
 * misconfigured URL. What it must never do is accept the delivery.
 */
function webhooksUnavailableRouter(): Router {
    const router = Router();
    router.use((_req, res) => {
        res.status(503).json({
            error: {
                code: 'WEBHOOKS_UNAVAILABLE',
                message:
                    'Payment webhooks are not configured on this deployment (no signing secret).',
                details: null,
            },
        });
    });
    return router;
}

/**
 * Stands in for the media routes when no bucket is configured, so a
 * misconfigured deploy returns a clear 503 rather than a confusing 404 that
 * looks like the feature was never built.
 */
function mediaUnavailableRouter(): Router {
    const router = Router();
    router.use((_req, res) => {
        res.status(503).json({
            error: {
                code: 'STORAGE_UNAVAILABLE',
                message: 'Media storage is not configured on this deployment.',
                details: null,
            },
        });
    });
    return router;
}

/**
 * The `ARTIST_INDIVIDUAL` organization a self-releasing artist is filed under.
 *
 * Implements `ISoloOrganizations` for @hitbox/access-control, which declares
 * the port but owns no organization table. The reason it exists at all is in
 * that interface: the ARTIST role's capabilities are organization-scoped, so an
 * artist assigned without an organization can never see their own drops or the
 * approvals waiting on them — and nothing fails until they open an empty
 * dashboard days later.
 *
 * Idempotent on the invited address. The slug carries a hash of the email
 * rather than the name, because two artists called "Nova" would otherwise
 * collide on a UNIQUE column and the second invitation would fail; the name is
 * still what everyone reads.
 */
async function ensureSoloOrganization(
    db: typeof prisma,
    input: { name: string | null; email: string },
): Promise<{ id: string; name: string }> {
    const email = input.email.trim().toLowerCase();
    const name = input.name?.trim() || email.split('@')[0] || 'Artist';
    const slug = `solo-${createHash('sha1').update(email).digest('hex').slice(0, 12)}`;

    const existing = await db.organization.findUnique({
        where: { slug },
        select: { id: true, name: true },
    });
    if (existing) return existing;

    const now = new Date();
    return db.organization.create({
        data: {
            id: randomUUID(),
            name,
            slug,
            type: OrganizationType.ARTIST_INDIVIDUAL,
            isActive: true,
            createdAt: now,
            updatedAt: now,
        },
        select: { id: true, name: true },
    });
}
