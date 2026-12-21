import { randomUUID } from 'node:crypto';
import type { Request, RequestHandler } from 'express';
import { asyncHandler } from '@hitbox/shared';
import { buildProductDetailAccess } from '../domain/product-access';
import type { ProductsPrincipal } from '../domain/product-access';
import {
    attachProductImagesSchema,
    createGroupDropSchema,
    createProductSchema,
    replaceGroupPartsSchema,
    listProductsQuerySchema,
    productDetailQuerySchema,
    publishProductSchema,
    replaceProductImagesSchema,
    setProductPricesSchema,
    setRewardPointsSchema,
    updateProductImageSchema,
    updateProductPriceSchema,
    updateProductSchema,
    marketIdQuerySchema,
} from '../dto/product.dto';
import type { ProductService } from '../service/product.service';

export class ProductController {
    /**
     * `resolvePrincipal` is needed by the admin detail route only: it is how
     * the detail screen learns whether the caller may see claim status.
     */
    constructor(
        private readonly service: ProductService,
        private readonly resolvePrincipal?: (req: Request) => Promise<ProductsPrincipal>,
    ) { }

    /** GET /products */
    list: RequestHandler = asyncHandler(async (req, res) => {
        const query = listProductsQuerySchema.parse(req.query);
        const result = await this.service.list(query);
        res.json({ data: result.items, meta: result.meta });
    });

    /**
     * GET /products/code/:groupCode
     *
     * The NFC routes that used to sit here (`/tag/:tagId` and
     * `/tag/:tagId/history`) are gone: tags moved to `Sku.tagId` and the
     * `ProductHistory` model was removed. The claims module's
     * `/api/v1/verify` and `/api/v1/ledger` own that surface now.
     */
    getByCode: RequestHandler = asyncHandler(async (req, res) => {
        const { marketId } = marketIdQuerySchema.parse(req.query);
        res.json({ data: await this.service.getByGroupCode(req.params.groupCode as string, marketId) });
    });

    /** GET /products/:id */
    getById: RequestHandler = asyncHandler(async (req, res) => {
        const { marketId } = marketIdQuerySchema.parse(req.query);
        res.json({ data: await this.service.getById(req.params.id as string, marketId) });
    });

    /**
     * GET /admin/products/:id — the detail screen.
     *
     * Catalog record + performance aggregates + a page of serialized units,
     * in one call. `skuPage`/`skuLimit` paginate the units; a 10,000-unit
     * edition is a legitimate drop.
     */
    getDetail: RequestHandler = asyncHandler(async (req, res) => {
        const query = productDetailQuerySchema.parse(req.query);
        if (!this.resolvePrincipal) {
            throw new Error('ProductController needs resolvePrincipal to serve the detail screen.');
        }
        const principal = await this.resolvePrincipal(req);
        res.json({
            data: await this.service.getDetail(
                {
                    id: req.params.id as string,
                    skuPage: query.skuPage,
                    skuLimit: query.skuLimit,
                    claimedStatus: query.claimedStatus,
                },
                // The guard records the grant it matched: a masked drop reader
                // gets the record without its commerce data.
                buildProductDetailAccess(
                    principal.permissions,
                    (req as Request & { authz?: { visibility?: string } }).authz?.visibility,
                ),
            ),
        });
    });

    /** POST /products */
    create: RequestHandler = asyncHandler(async (req, res) => {
        const dto = createProductSchema.parse(req.body);
        res.status(201).json({ data: await this.service.create(dto) });
    });

    /** POST /admin/products/groups — create a box (group drop). */
    createGroup: RequestHandler = asyncHandler(async (req, res) => {
        const dto = createGroupDropSchema.parse(req.body);
        res.status(201).json({ data: await this.service.createGroup(dto) });
    });

    /** GET /admin/products/:id/parts — what is in a box. */
    listParts: RequestHandler = asyncHandler(async (req, res) => {
        res.json({ data: await this.service.listParts(req.params.id as string) });
    });

    /** PUT /admin/products/:id/parts — replace a box's contents (DRAFT or REJECTED only). */
    replaceParts: RequestHandler = asyncHandler(async (req, res) => {
        const dto = replaceGroupPartsSchema.parse(req.body);
        res.json({ data: await this.service.replaceParts(req.params.id as string, dto) });
    });

    /** PATCH /products/:id */
    update: RequestHandler = asyncHandler(async (req, res) => {
        const dto = updateProductSchema.parse(req.body);
        res.json({ data: await this.service.update(req.params.id as string, dto) });
    });

    /** DELETE /products/:id — soft archive */
    archive: RequestHandler = asyncHandler(async (req, res) => {
        await this.service.archive(req.params.id as string);
        res.status(204).send();
    });

    /**
     * POST /admin/products/:id/publish — take the drop live.
     *
     * A route of its own rather than `PATCH { status }`, because publishing
     * asks whether the drop is *allowed* to go live — its owner's approval,
     * its compliance evidence, its price, its minted units — and those are
     * questions about the whole record, not about one field.
     *
     * `userId` is read off `req.authz`, which the permission guard sets. A
     * plain property read, not an import: this module never depends on the
     * authorization package.
     */
    publish: RequestHandler = asyncHandler(async (req, res) => {
        const dto = publishProductSchema.parse(req.body ?? {});
        const correlated = req as typeof req & {
            correlationId?: string;
            authz?: { userId?: string };
        };
        res.json({
            data: await this.service.publish({
                id: req.params.id as string,
                dto,
                actorId: correlated.authz?.userId ?? 'unknown',
                // A fresh id still joins the audit row to itself; one that threw
                // because the middleware was not mounted is a lost record.
                correlationId: correlated.correlationId ?? randomUUID(),
            }),
        });
    });

    /** PUT /admin/products/:id/reward-points — System Admin only. */
    setRewardPoints: RequestHandler = asyncHandler(async (req, res) => {
        const dto = setRewardPointsSchema.parse(req.body);
        const correlated = req as typeof req & {
            correlationId?: string;
            authz?: { userId?: string };
        };
        res.json({
            data: await this.service.setRewardPoints({
                id: req.params.id as string,
                dto,
                actorId: correlated.authz?.userId ?? 'unknown',
                correlationId: correlated.correlationId ?? randomUUID(),
            }),
        });
    });

    // ── Prices ──────────────────────────────────────────────────────────
    //
    // Like the gallery, every mutation returns the WHOLE price list: a drop's
    // pricing is read as a table, and a response carrying one row leaves the
    // client re-fetching to render the change it just made.

    /** GET /admin/products/:id/prices */
    listPrices: RequestHandler = asyncHandler(async (req, res) => {
        res.json({ data: await this.service.listPrices(req.params.id as string) });
    });

    /** PUT /admin/products/:id/prices — replace the price list */
    setPrices: RequestHandler = asyncHandler(async (req, res) => {
        const dto = setProductPricesSchema.parse(req.body);
        res.json({ data: await this.service.setPrices(req.params.id as string, dto) });
    });

    /** PATCH /admin/products/:id/prices/:priceId */
    updatePrice: RequestHandler = asyncHandler(async (req, res) => {
        const dto = updateProductPriceSchema.parse(req.body);
        res.json({
            data: await this.service.updatePrice(
                req.params.id as string,
                req.params.priceId as string,
                dto,
            ),
        });
    });

    /** DELETE /admin/products/:id/prices/:priceId */
    removePrice: RequestHandler = asyncHandler(async (req, res) => {
        res.json({
            data: await this.service.removePrice(
                req.params.id as string,
                req.params.priceId as string,
            ),
        });
    });

    // ── Gallery ─────────────────────────────────────────────────────────
    //
    // Every mutation returns the WHOLE gallery, not just the row it touched.
    // Positions and the primary flag are cross-row invariants, so a response
    // carrying one row would leave the client guessing what happened to the
    // others — and guessing wrong every time a reorder cascaded.

    /** GET /admin/products/:id/images */
    listImages: RequestHandler = asyncHandler(async (req, res) => {
        res.json({ data: await this.service.listImages(req.params.id as string) });
    });

    /** POST /admin/products/:id/images — append */
    attachImages: RequestHandler = asyncHandler(async (req, res) => {
        const dto = attachProductImagesSchema.parse(req.body);
        res.status(201).json({
            data: await this.service.attachImages(req.params.id as string, dto),
        });
    });

    /** PUT /admin/products/:id/images — replace the gallery wholesale */
    replaceImages: RequestHandler = asyncHandler(async (req, res) => {
        const dto = replaceProductImagesSchema.parse(req.body);
        res.json({ data: await this.service.replaceImages(req.params.id as string, dto) });
    });

    /** PATCH /admin/products/:id/images/:imageId */
    updateImage: RequestHandler = asyncHandler(async (req, res) => {
        const dto = updateProductImageSchema.parse(req.body);
        res.json({
            data: await this.service.updateImage(
                req.params.id as string,
                req.params.imageId as string,
                dto,
            ),
        });
    });

    /** DELETE /admin/products/:id/images/:imageId */
    removeImage: RequestHandler = asyncHandler(async (req, res) => {
        res.json({
            data: await this.service.removeImage(
                req.params.id as string,
                req.params.imageId as string,
            ),
        });
    });
}
