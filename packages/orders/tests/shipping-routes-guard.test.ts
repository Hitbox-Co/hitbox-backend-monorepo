import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import express from 'express';
import type { RequestHandler } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createOrdersModule } from '../src/module';

/**
 * A shipping rate decides what every buyer is charged, so the setup routes are
 * for platform-wide staff only (`globalOnly`), and a brand's staff cannot reach
 * them. The guard here answers with the permission it was asked for; the handlers
 * behind it never run.
 */

const asked: { capability: string; globalOnly: boolean | undefined }[] = [];
const guard = {
    requirePermission(capability: string, options?: { globalOnly?: boolean }): RequestHandler {
        return (_req, res) => {
            asked.push({ capability, globalOnly: options?.globalOnly });
            res.status(200).json({ capability, globalOnly: options?.globalOnly ?? false });
        };
    },
};

let server: Server;
let base: string;

beforeAll(async () => {
    const orders = createOrdersModule({
        prisma: {} as never,
        eventBus: { subscribe: jest.fn(), publish: jest.fn() } as never,
        guard,
        resolveCaller: (async () => ({ userId: 'staff-1' })) as never,
        audit: {} as never,
        resolveBuyer: () => 'buyer-1',
    });
    const app = express();
    app.use('/admin/orders', orders.createRouter((_req, _res, next) => next()));
    await new Promise<void>((resolve) => {
        server = app.listen(0, resolve);
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/orders`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const ID = '8c1e2f6a-0000-4000-8000-000000000000';

describe('shipping setup routes are platform-staff only', () => {
    it.each([
        ['GET', '/shipping/warehouses', 'order:read'],
        ['GET', '/shipping/rates', 'order:read'],
        ['POST', '/shipping/warehouses', 'order:manage'],
        ['PATCH', `/shipping/warehouses/${ID}`, 'order:manage'],
        ['DELETE', `/shipping/warehouses/${ID}`, 'order:manage'],
        ['POST', '/shipping/rates', 'order:manage'],
        ['PATCH', `/shipping/rates/${ID}`, 'order:manage'],
        ['DELETE', `/shipping/rates/${ID}`, 'order:manage'],
    ])('%s /admin/orders%s needs %s with globalOnly', async (method, path, capability) => {
        const res = await fetch(`${base}${path}`, { method });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ capability, globalOnly: true });
    });

    it('"shipping" is not read as an order id', async () => {
        asked.length = 0;
        await fetch(`${base}/shipping/rates`);
        // The first guard to run was the shipping one (read, globalOnly), not the order-detail route's.
        expect(asked[0]).toEqual({ capability: 'order:read', globalOnly: true });
    });
});
