import type { RequestHandler } from 'express';
import { asyncHandler } from '@hitbox/shared';
import {
    createShippingRateSchema,
    createWarehouseSchema,
    deleteRateQuerySchema,
    idParamSchema,
    listShippingRatesQuerySchema,
    listWarehousesQuerySchema,
    updateShippingRateSchema,
    updateWarehouseSchema,
} from '../dto/shipping-config.dto';
import type { ShippingConfigService } from '../service/shipping-config.service';
import type { OrderCallerResolver } from './order.controller';

/** Warehouses and shipping rates — docs/orders/shipping-rates.md. Platform staff only. */
export class ShippingConfigController {
    constructor(
        private readonly service: ShippingConfigService,
        private readonly resolveCaller: OrderCallerResolver,
    ) { }

    listWarehouses: RequestHandler = asyncHandler(async (req, res) => {
        const query = listWarehousesQuerySchema.parse(req.query);
        res.json({ data: await this.service.listWarehouses(query) });
    });

    createWarehouse: RequestHandler = asyncHandler(async (req, res) => {
        const dto = createWarehouseSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.status(201).json({ data: await this.service.createWarehouse(dto, caller.userId) });
    });

    updateWarehouse: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        const dto = updateWarehouseSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.json({ data: await this.service.updateWarehouse(id, dto, caller.userId) });
    });

    archiveWarehouse: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        const caller = await this.resolveCaller(req);
        await this.service.archiveWarehouse(id, caller.userId);
        res.status(204).end();
    });

    listRates: RequestHandler = asyncHandler(async (req, res) => {
        const query = listShippingRatesQuerySchema.parse(req.query);
        res.json({ data: await this.service.listRates(query) });
    });

    createRate: RequestHandler = asyncHandler(async (req, res) => {
        const dto = createShippingRateSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.status(201).json({ data: await this.service.createRate(dto, caller.userId) });
    });

    updateRate: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        const dto = updateShippingRateSchema.parse(req.body);
        const caller = await this.resolveCaller(req);
        res.json({ data: await this.service.updateRate(id, dto, caller.userId) });
    });

    /** DELETE /shipping/rates/:id archives; with `?permanent=true` it deletes an unused rate for good. */
    archiveRate: RequestHandler = asyncHandler(async (req, res) => {
        const { id } = idParamSchema.parse(req.params);
        const { permanent } = deleteRateQuerySchema.parse(req.query);
        const caller = await this.resolveCaller(req);
        if (permanent) await this.service.deleteRate(id, caller.userId);
        else await this.service.archiveRate(id, caller.userId);
        res.status(204).end();
    });
}
