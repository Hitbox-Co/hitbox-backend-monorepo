import { Router } from 'express';
import type { Request, RequestHandler } from 'express';
import type { PrismaClient } from '@hitbox/database';
import { createModuleLogger } from '@hitbox/shared';
import type { IEventBus } from '@hitbox/shared';
import type { IProductDiscovery } from '@hitbox/discover';
import type { IListingCatalog } from '@hitbox/marketplace';
import {
    COMMERCE_READ_VISIBILITY,
    DROP_POINTS_CAPABILITY,
    DROP_TYPE_MANAGE_CAPABILITY,
    PRODUCT_READ_CAPABILITY,
    PRODUCT_WRITE_CAPABILITY,
    PRODUCTS_MODULE,
} from './constants/products.constant';
import { ProductCache } from './cache/product-cache';
import { CollectionMembershipAdapter } from './domain/collection-membership.adapter';
import { ProductController } from './controller/product.controller';
import { MarketplaceListingAdapter } from './domain/marketplace-listing.adapter';
import { ProductDiscoveryAdapter } from './domain/product-discovery.adapter';
import { DropCardLookupAdapter } from './domain/drop-card-lookup.adapter';
import type { IMediaUrlResolver } from './domain/interfaces/media-url-resolver.interface';
import type { IMediaAssets } from './domain/interfaces/media-assets.interface';
import type { IMarketLookup } from './domain/interfaces/market-lookup.interface';
import type { ISkuMinting } from './domain/interfaces/sku-minting.interface';
import type { IProductAudit } from './domain/interfaces/product-audit.interface';
import type { IReleaseGate } from './domain/interfaces/release-gate.interface';
import type { ProductsPrincipal } from './domain/product-access';
import { ProductRepository } from './repository/product.repository';
import { ProductService } from './service/product.service';
import { DropTypeController } from './drop-type/drop-type.controller';
import { DropTypeRepository } from './drop-type/drop-type.repository';
import { DropTypeService } from './drop-type/drop-type.service';
import { VariantController } from './variant/variant.controller';
import { VariantRepository } from './variant/variant.repository';
import { VariantService } from './variant/variant.service';
import { VariantPolicyAdapter } from './domain/variant-policy.adapter';

export interface ProductsModuleDeps {
    prisma: PrismaClient;
    eventBus: IEventBus;
    /**
     * Resolves a `MediaAsset.storageRef` to a renderable URL.
     *
     * Optional: omit it and every `imageUrl` comes back null rather than the
     * catalog failing — which is the right behaviour on a deploy with no
     * bucket configured, where the media routes are not mounted either.
     */
    mediaUrls?: IMediaUrlResolver | undefined;
    /**
     * Mints the serialized units of a drop, so `POST /admin/products` can
     * create a catalog entry and its edition in one transaction.
     *
     * Optional: omit it and a create carrying a `skus` block is refused with a
     * clear error, rather than quietly producing a drop with no units.
     */
    skuMinting?: ISkuMinting | undefined;
    /**
     * Validates media assets before they are joined into a product gallery.
     * Provided by @hitbox/media, which owns the `MediaAsset` table.
     *
     * Optional: omit it and image attachment is refused with a clear error
     * rather than writing joins nobody checked.
     */
    mediaAssets?: IMediaAssets | undefined;
    /**
     * Resolves the markets a price refers to. Provided by @hitbox/markets,
     * which owns the `Market` table and its settlement currency.
     *
     * Optional: omit it and pricing is refused with a clear error. Since at
     * least one price is required to create a drop, a deployment without this
     * cannot create products at all — which is the honest outcome.
     */
    markets?: IMarketLookup | undefined;
    /**
     * Answers "has this drop cleared review?" before it is published.
     * Provided by @hitbox/releases, which owns `ReleaseApproval`.
     *
     * Optional: omit it and publishing is REFUSED rather than allowed. A
     * deployment that cannot verify an approval must not take drops live on
     * the assumption that one exists.
     */
    releaseGate?: IReleaseGate | undefined;
    /**
     * The compliance trail for publication. Optional so tests need not wire
     * the audit module; a server must pass the real recorder.
     */
    audit?: IProductAudit | undefined;
    /**
     * Required only to build the admin router. The public catalog router is
     * read-only and needs no authorization.
     */
    guard?: ProductsPermissionGuard | undefined;
    /**
     * Reads the caller's permission keys, so the admin detail screen can
     * decide whether claim status may be shown (an artist never sees it). The
     * adapter that lets products read grants without importing the
     * authorization module. Required only to build the admin router.
     */
    resolvePrincipal?: ((req: Request) => Promise<ProductsPrincipal>) | undefined;
}

/** Structural guard — the shape of `requirePermission`, not an import. */
export interface ProductsPermissionGuard {
    requirePermission(
        capability: string,
        options?: {
            /** May be async: finding the drop's owner is a query. */
            context?: (
                req: Request,
            ) =>
                | { organizationId?: string | null; ownerId?: string | null }
                | Promise<{ organizationId?: string | null; ownerId?: string | null }>;
            globalOnly?: boolean;
            /** Refuse a matching grant that reveals less than this (e.g. `drop:read:masked`). */
            minVisibility?: 'PUBLIC' | 'MASKED' | 'PARTIAL' | 'FULL';
        },
    ): RequestHandler;
}

export interface ProductsModule {
    service: ProductService;
    /** Injected into createDiscoverModule — discover's port, products' adapter. */
    discovery: IProductDiscovery;
    /** Injected into createMarketplaceModule — marketplace's port, products' adapter. */
    listings: IListingCatalog;
    /** Cards with state for a known set of drops — social's wishlist and orders' cart ports. */
    cards: DropCardLookupAdapter;
    /**
     * Variant rules for other modules: skus asks before minting, releases
     * asks at submit. Satisfies their ports structurally.
     */
    variantPolicy: VariantPolicyAdapter;
    /**
     * Injected into createArtistModule — artist's `IDropCollectionMembership`
     * port. An artist filing their own active drops into their collections.
     */
    collectionMembership: CollectionMembershipAdapter;
    /** Drop-type administration. Mounted at /api/v1/admin/drop-types. */
    createDropTypesRouter(requireAuth: RequestHandler): Router;
    /** Public, read-only catalog. Mounted at /api/v1/products. */
    createRouter(requireAuth: RequestHandler): Router;
    /** Catalog administration. Mounted at /api/v1/admin/products. */
    createAdminRouter(requireAuth: RequestHandler): Router;
}

export function createProductsModule(deps: ProductsModuleDeps): ProductsModule {
    const logger = createModuleLogger(PRODUCTS_MODULE);

    const cache = new ProductCache();
    const products = new ProductRepository(deps.prisma, cache);
    const dropTypes = new DropTypeRepository(deps.prisma);
    const variants = new VariantRepository(deps.prisma, cache);
    const dropTypeService = new DropTypeService({ dropTypes, eventBus: deps.eventBus, logger });
    const variantService = new VariantService({ variants, eventBus: deps.eventBus, logger });
    const service = new ProductService({
        products,
        dropTypes,
        variants,
        eventBus: deps.eventBus,
        logger,
        mediaUrls: deps.mediaUrls,
        skuMinting: deps.skuMinting,
        mediaAssets: deps.mediaAssets,
        markets: deps.markets,
        releaseGate: deps.releaseGate,
        audit: deps.audit,
    });

    return {
        service,
        discovery: new ProductDiscoveryAdapter(products, deps.mediaUrls),
        listings: new MarketplaceListingAdapter(products, deps.mediaUrls),
        cards: new DropCardLookupAdapter(products, deps.mediaUrls),
        collectionMembership: new CollectionMembershipAdapter(products, deps.eventBus),
        variantPolicy: new VariantPolicyAdapter(variants),

        createDropTypesRouter(requireAuth) {
            if (!deps.guard) {
                throw new Error(
                    'createProductsModule({ guard }) is required to build the drop-types router.',
                );
            }
            const { guard } = deps;
            const controller = new DropTypeController(dropTypeService);
            const router = Router();
            router.use(requireAuth);

            // Reading is what every drop-creation screen does first, so it
            // takes the same capability as reading a drop — at FULL
            // visibility: a masked drop reader (`drop:read:masked`) creates no
            // drops and is refused. docs/authorization/masked-drop-read.md.
            const read = guard.requirePermission(PRODUCT_READ_CAPABILITY, {
                minVisibility: COMMERCE_READ_VISIBILITY,
            });
            // Changing a type changes the rules for every drop that uses it:
            // System Admin only.
            const manage = guard.requirePermission(DROP_TYPE_MANAGE_CAPABILITY, { globalOnly: true });

            router.get('/', read, controller.list);
            router.get('/:code', read, controller.get);
            router.post('/', manage, controller.create);
            router.patch('/:code', manage, controller.update);

            router.post('/:code/dimensions', manage, controller.addDimension);
            router.patch('/:code/dimensions/:dimension', manage, controller.updateDimension);
            router.delete('/:code/dimensions/:dimension', manage, controller.archiveDimension);
            router.post('/:code/dimensions/:dimension/restore', manage, controller.restoreDimension);

            router.post('/:code/dimensions/:dimension/values', manage, controller.addValue);
            router.patch('/:code/dimensions/:dimension/values/:value', manage, controller.updateValue);
            router.delete('/:code/dimensions/:dimension/values/:value', manage, controller.archiveValue);
            router.post(
                '/:code/dimensions/:dimension/values/:value/restore',
                manage,
                controller.restoreValue,
            );
            return router;
        },
        createRouter(_requireAuth) {
            const controller = new ProductController(service);
            const router = Router();

            // Public catalog, read-only. The NFC tag routes that used to live
            // here moved out with the schema restructure — tags belong to Sku
            // now, and provenance to the claims module's /verify and /ledger.
            router.get('/', controller.list);
            router.get('/code/:groupCode', controller.getByCode);
            router.get('/:id', controller.getById);

            // Catalog *writes* used to sit here behind `requireAuth` alone,
            // which let any signed-in buyer create or archive a drop. They
            // moved to createAdminRouter() below, behind a capability.
            return router;
        },

        createAdminRouter(requireAuth) {
            if (!deps.guard || !deps.resolvePrincipal) {
                throw new Error(
                    'createProductsModule({ guard, resolvePrincipal }) is required to build the admin router.',
                );
            }
            const controller = new ProductController(service, deps.resolvePrincipal);
            const router = Router();
            router.use(requireAuth);

            const { guard } = deps;

            // ── Reads name the drop whose organization decides ────────────
            //
            // `drop:read` is held by an artist and a Brand Admin only through
            // `drop:manage:organization` — MANAGE is the one sanctioned
            // implication, and the catalog has no `drop:read:organization` at
            // all. An organization-scoped grant is rejected outright when the
            // request names no organization, so guarding these with the bare
            // capability made the drop detail screen platform-staff-only: an
            // artist could be asked to approve a drop and then get a 403
            // opening it.
            //
            // The writes below stay `globalOnly` — catalog administration is
            // platform-wide by design, and that is unchanged.
            const dropOrganization = async (req: Request) => ({
                organizationId: req.params.id
                    ? await products.organizationIdOf(req.params.id)
                    : null,
            });

            // The detail screen: catalog record + performance + SKU units.
            router.get(
                '/:id',
                guard.requirePermission(PRODUCT_READ_CAPABILITY, { context: dropOrganization }),
                controller.getDetail,
            );

            // Catalog administration is platform-wide only. A Brand Admin
            // holding `drop:manage:organization` manages their own drops
            // through their own surface; the admin catalog edits every
            // organization's, so it takes a global grant.
            router.post(
                '/',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.create,
            );
            router.patch(
                '/:id',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.update,
            );

            // Boxes (group drops): HitBox admins only, like every catalog write.
            // docs/products/group-drops.md
            router.post(
                '/groups',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.createGroup,
            );
            router.get(
                '/:id/parts',
                guard.requirePermission(PRODUCT_READ_CAPABILITY, { context: dropOrganization }),
                controller.listParts,
            );
            router.put(
                '/:id/parts',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.replaceParts,
            );
            router.delete(
                '/:id',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.archive,
            );

            /**
             * Taking a drop live.
             *
             * Its own route because publishing is a transition with
             * preconditions — the owner's approval above all — and `PATCH`
             * carries none. `status` was removed from the update schema in the
             * same change: a gate is worthless while an ungated door sits next
             * to it.
             */
            router.post(
                '/:id/publish',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.publish,
            );

            // Reward points: System Admin only. `drop:configure` is not
            // implied by `drop:manage`, so a Drop Manager — and an artist —
            // who can edit the drop still cannot set its points.
            router.put(
                '/:id/reward-points',
                guard.requirePermission(DROP_POINTS_CAPABILITY, { globalOnly: true }),
                controller.setRewardPoints,
            );

            // Market pricing. Reading takes the same capability as the detail
            // screen, but at FULL visibility: a price row carries costOfGoods,
            // i.e. margin, so a masked drop reader is refused. Writing is
            // catalog administration like any other edit.
            router.get(
                '/:id/prices',
                guard.requirePermission(PRODUCT_READ_CAPABILITY, {
                    context: dropOrganization,
                    minVisibility: COMMERCE_READ_VISIBILITY,
                }),
                controller.listPrices,
            );
            router.put(
                '/:id/prices',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.setPrices,
            );
            router.patch(
                '/:id/prices/:priceId',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.updatePrice,
            );
            router.delete(
                '/:id/prices/:priceId',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.removePrice,
            );

            // Variants — the drop's sellable options (size × color, pack size…).
            // Reading takes the detail screen's capability; writing is catalog
            // administration. The type's rules and the DRAFT/REJECTED gate
            // are enforced in VariantService, not here.
            const variantController = new VariantController(variantService);
            router.get(
                '/:id/variants',
                guard.requirePermission(PRODUCT_READ_CAPABILITY, { context: dropOrganization }),
                variantController.list,
            );
            router.post(
                '/:id/variants',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                variantController.create,
            );
            router.post(
                '/:id/variants/generate',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                variantController.generate,
            );
            router.patch(
                '/:id/variants/:variantId',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                variantController.update,
            );
            router.delete(
                '/:id/variants/:variantId',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                variantController.remove,
            );

            // Gallery. Reading takes the same capability as the detail screen;
            // writing is catalog administration like any other product edit.
            router.get(
                '/:id/images',
                guard.requirePermission(PRODUCT_READ_CAPABILITY, { context: dropOrganization }),
                controller.listImages,
            );
            router.post(
                '/:id/images',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.attachImages,
            );
            router.put(
                '/:id/images',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.replaceImages,
            );
            router.patch(
                '/:id/images/:imageId',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.updateImage,
            );
            router.delete(
                '/:id/images/:imageId',
                guard.requirePermission(PRODUCT_WRITE_CAPABILITY, { globalOnly: true }),
                controller.removeImage,
            );

            return router;
        },
    };
}
