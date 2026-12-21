import assert from 'node:assert/strict';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import {
    DEFAULT_CORS_ALLOWED_ORIGINS,
    createCorsMiddleware,
    resolveCorsConfig,
    type CorsEnv,
} from '../src/cors';

/**
 * The API accepts browser requests only from the configured origins. Requests
 * with no Origin (Stripe webhook, curl, mobile) are untouched. Uses node:http
 * rather than fetch so the Origin header is sent exactly as given.
 */

const APP = 'https://app.hitboxcollectibles.com';
const CONSOLE = 'https://console.hitboxcollectibles.com';
const EVIL = 'https://evil.example.com';
const LOCAL = 'http://localhost:3000';

interface Reply {
    status: number;
    headers: Record<string, string | string[] | undefined>;
    body: string;
}

function send(base: string, method: string, path: string, headers: Record<string, string> = {}): Promise<Reply> {
    return new Promise((resolve, reject) => {
        const req = httpRequest(`${base}${path}`, { method, headers }, (res) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (c: string) => (body += c));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
}

async function startApp(env: CorsEnv): Promise<{ base: string; server: Server }> {
    const app = express();
    app.use(createCorsMiddleware(resolveCorsConfig(env)));
    app.get('/api/v1/ping', (_req, res) => {
        res.json({ ok: true });
    });
    app.post('/webhooks/payments/stripe', (_req, res) => {
        res.json({ received: true });
    });
    const server = await new Promise<Server>((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const { port } = server.address() as AddressInfo;
    return { base: `http://127.0.0.1:${port}`, server };
}

const preflight = (origin: string) => ({
    Origin: origin,
    'Access-Control-Request-Method': 'POST',
    'Access-Control-Request-Headers': 'authorization,content-type,idempotency-key',
});

describe('CORS with the default (production) allow-list', () => {
    let base = '';
    let server: Server;
    before(async () => ({ base, server } = await startApp({ NODE_ENV: 'development' })));
    after(() => server.close());

    it('reflects an allowed origin', async () => {
        const res = await send(base, 'GET', '/api/v1/ping', { Origin: CONSOLE });
        assert.equal(res.status, 200);
        assert.equal(res.headers['access-control-allow-origin'], CONSOLE);
        assert.match(String(res.headers['vary']), /Origin/);
    });

    it('accepts every default origin', async () => {
        for (const origin of DEFAULT_CORS_ALLOWED_ORIGINS) {
            const res = await send(base, 'GET', '/api/v1/ping', { Origin: origin });
            assert.equal(res.headers['access-control-allow-origin'], origin);
        }
    });

    it('sends no CORS headers to a disallowed origin', async () => {
        for (const origin of [EVIL, APP, 'http://app.hitboxcollectibles.com', 'https://app.hitboxcollectibles.com.evil.io', 'null']) {
            const res = await send(base, 'GET', '/api/v1/ping', { Origin: origin });
            assert.equal(res.headers['access-control-allow-origin'], undefined, origin);
            assert.equal(res.headers['access-control-allow-credentials'], undefined, origin);
            assert.match(String(res.headers['vary']), /Origin/, origin);
        }
    });

    it('answers a preflight from an allowed origin with the methods and headers the app uses', async () => {
        const res = await send(base, 'OPTIONS', '/api/v1/ping', preflight(CONSOLE));
        assert.equal(res.status, 204);
        assert.equal(res.headers['access-control-allow-origin'], CONSOLE);
        assert.match(String(res.headers['access-control-allow-methods']), /POST/);
        assert.match(String(res.headers['access-control-allow-methods']), /DELETE/);
        assert.match(String(res.headers['access-control-allow-headers']), /authorization/i);
        assert.match(String(res.headers['access-control-allow-headers']), /idempotency-key/i);
    });

    it('refuses a preflight from a disallowed origin', async () => {
        const res = await send(base, 'OPTIONS', '/api/v1/ping', preflight(EVIL));
        assert.equal(res.status, 403);
        assert.equal(res.headers['access-control-allow-origin'], undefined);
        assert.equal(res.headers['access-control-allow-methods'], undefined);
    });

    it('passes requests with no Origin through untouched (Stripe webhook, curl, mobile)', async () => {
        const res = await send(base, 'POST', '/webhooks/payments/stripe');
        assert.equal(res.status, 200);
        assert.deepEqual(JSON.parse(res.body), { received: true });
        assert.equal(res.headers['access-control-allow-origin'], undefined);
    });

    it('does not allow localhost unless opted in', async () => {
        const res = await send(base, 'GET', '/api/v1/ping', { Origin: LOCAL });
        assert.equal(res.headers['access-control-allow-origin'], undefined);
        assert.equal((await send(base, 'OPTIONS', '/api/v1/ping', preflight(LOCAL))).status, 403);
    });
});

describe('CORS with CORS_ALLOW_LOCALHOST=true', () => {
    let base = '';
    let server: Server;
    before(async () => ({ base, server } = await startApp({ NODE_ENV: 'development', CORS_ALLOW_LOCALHOST: 'true' })));
    after(() => server.close());

    it('allows http://localhost and 127.0.0.1 on any port', async () => {
        for (const origin of [LOCAL, 'http://localhost:5173', 'http://127.0.0.1:8081', 'http://localhost']) {
            const res = await send(base, 'GET', '/api/v1/ping', { Origin: origin });
            assert.equal(res.headers['access-control-allow-origin'], origin, origin);
        }
        assert.equal((await send(base, 'OPTIONS', '/api/v1/ping', preflight(LOCAL))).status, 204);
    });

    it('still allows the configured origins and still rejects others', async () => {
        assert.equal((await send(base, 'GET', '/api/v1/ping', { Origin: CONSOLE })).headers['access-control-allow-origin'], CONSOLE);
        for (const origin of [EVIL, 'https://localhost:3000', 'http://localhost.evil.io']) {
            const res = await send(base, 'GET', '/api/v1/ping', { Origin: origin });
            assert.equal(res.headers['access-control-allow-origin'], undefined, origin);
        }
    });
});

describe('resolveCorsConfig', () => {
    it('defaults to the two production origins: the apex and the console', () => {
        const config = resolveCorsConfig({});
        assert.deepEqual([...config.allowedOrigins].sort(), [...DEFAULT_CORS_ALLOWED_ORIGINS].sort());
        assert.equal(config.allowLocalhost, false);
    });

    it('treats a blank CORS_ALLOWED_ORIGINS as unset', () => {
        assert.equal(resolveCorsConfig({ CORS_ALLOWED_ORIGINS: '  ' }).allowedOrigins.size, 2);
    });

    it('reads a comma-separated list, trimming spaces and trailing slashes', () => {
        const config = resolveCorsConfig({ CORS_ALLOWED_ORIGINS: ' https://app.hitboxcollectibles.com/ , http://localhost:3000,' });
        assert.deepEqual([...config.allowedOrigins], [APP, LOCAL]);
    });

    it('lets a developer restrict the list to the app origin only', () => {
        const config = resolveCorsConfig({ CORS_ALLOWED_ORIGINS: APP });
        assert.deepEqual([...config.allowedOrigins], [APP]);
    });

    it('only the literal "true" enables localhost', () => {
        for (const value of ['TRUE', '1', 'yes', 'false', '', ' true']) {
            assert.equal(resolveCorsConfig({ CORS_ALLOW_LOCALHOST: value }).allowLocalhost, false, value);
        }
    });

    it('refuses CORS_ALLOW_LOCALHOST=true in production', () => {
        assert.throws(
            () => resolveCorsConfig({ NODE_ENV: 'production', CORS_ALLOW_LOCALHOST: 'true' }),
            /must not be set when NODE_ENV=production/,
        );
    });

    it('rejects a wildcard and malformed entries', () => {
        for (const value of ['*', 'app.hitboxcollectibles.com', 'https://app.hitboxcollectibles.com/path', 'ftp://x.com']) {
            assert.throws(() => resolveCorsConfig({ CORS_ALLOWED_ORIGINS: value }), /CORS_ALLOWED_ORIGINS/, value);
        }
    });
});
