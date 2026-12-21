import cors from "cors";
import type { CorsOptions } from "cors";
import type { RequestHandler } from "express";

/**
 * Browser origin allow-list (docs/cors.md).
 *
 * CORS only governs browsers. A request with no `Origin` header —
 * server-to-server (the Stripe webhook), curl, the mobile app — is passed
 * through untouched. A browser request from an origin that is not on the list
 * gets no `Access-Control-Allow-*` headers, so the browser will not let the
 * page read the response, and its preflight is refused with 403.
 *
 * Kept free of `@hitbox/shared` so it can be tested with a plain env object.
 */

export const DEFAULT_CORS_ALLOWED_ORIGINS: readonly string[] = [
    "https://hitboxcollectibles.com",
    "https://console.hitboxcollectibles.com",
];

export interface CorsEnv {
    NODE_ENV?: string;
    /** Comma-separated exact origins. Unset or blank → the production defaults. */
    CORS_ALLOWED_ORIGINS?: string;
    /** Literal "true" also allows `http://localhost:<port>` / `http://127.0.0.1:<port>`. Refused in production. */
    CORS_ALLOW_LOCALHOST?: string;
}

export interface CorsConfig {
    allowedOrigins: ReadonlySet<string>;
    allowLocalhost: boolean;
}

const LOCALHOST_ORIGIN = /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/;

/** Turns one configured entry into the exact form a browser sends in `Origin`. */
function normalizeOrigin(entry: string): string {
    let url: URL;
    try {
        url = new URL(entry);
    } catch {
        throw new Error(`CORS_ALLOWED_ORIGINS: "${entry}" is not a valid origin (expected e.g. https://app.example.com)`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error(`CORS_ALLOWED_ORIGINS: "${entry}" must use http or https`);
    }
    if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash || url.username || url.password) {
        throw new Error(`CORS_ALLOWED_ORIGINS: "${entry}" must be a bare origin, with no path, query or credentials`);
    }
    return url.origin;
}

export function resolveCorsConfig(env: CorsEnv): CorsConfig {
    const raw = env.CORS_ALLOWED_ORIGINS?.trim();
    const entries = raw
        ? raw.split(",").map((s) => s.trim()).filter(Boolean)
        : [...DEFAULT_CORS_ALLOWED_ORIGINS];
    if (entries.includes("*")) {
        throw new Error('CORS_ALLOWED_ORIGINS: "*" is not allowed — list each origin explicitly');
    }

    const allowLocalhost = env.CORS_ALLOW_LOCALHOST === "true";
    if (allowLocalhost && env.NODE_ENV === "production") {
        throw new Error("CORS_ALLOW_LOCALHOST=true must not be set when NODE_ENV=production");
    }

    return { allowedOrigins: new Set(entries.map(normalizeOrigin)), allowLocalhost };
}

export function isOriginAllowed(config: CorsConfig, origin: string): boolean {
    if (config.allowedOrigins.has(origin)) return true;
    return config.allowLocalhost && LOCALHOST_ORIGIN.test(origin);
}

export function createCorsMiddleware(config: CorsConfig): RequestHandler {
    const options: CorsOptions = {
        // Reflect the request's Origin only when it is on the list; otherwise
        // emit no CORS headers. Methods and allowed headers keep the `cors`
        // defaults the app already relied on (all REST verbs; request headers
        // such as Authorization and Idempotency-Key reflected on preflight).
        // No credentials: auth is a Bearer token, not a cookie.
        origin: (origin, cb) => cb(null, origin !== undefined && isOriginAllowed(config, origin)),
        maxAge: 600,
    };
    const handler = cors(options);

    return (req, res, next) => {
        const origin = req.headers.origin;
        // The answer depends on Origin whether or not it is allowed: without
        // Vary on a refusal, a shared cache could hand the header-less copy
        // to an allowed origin.
        if (origin !== undefined) res.vary("Origin");
        if (
            origin !== undefined &&
            req.method === "OPTIONS" &&
            req.headers["access-control-request-method"] !== undefined &&
            !isOriginAllowed(config, origin)
        ) {
            res.status(403).end();
            return;
        }
        handler(req, res, next);
    };
}
