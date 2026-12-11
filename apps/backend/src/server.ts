import { env, logger } from "@hitbox/shared";
import { prisma } from "@hitbox/database";
import { leadsPrisma } from "@hitbox/leads";
import { createApp } from "./app";
import { bootstrap } from "./bootstrap";
import { createQuarterlyPayoutTrigger } from "./jobs/quarterly-payout-trigger";

const bootstrapped = bootstrap();
const app = createApp(bootstrapped);

const HOST = "0.0.0.0";

const server = app.listen(env.PORT, HOST, () => {
    logger.info(`🚀 Server running on ${HOST}:${env.PORT}`);
});

// Subscribe the authorization cache to invalidation broadcasts so a role
// revoked on another instance is evicted here within milliseconds rather
// than waiting out the in-process TTL.
void bootstrapped.startCaches().catch((err: unknown) =>
    logger.warn({ err }, 'authz cache subscription failed — staleness bounded by its TTL'));

// Warm the DB connection at boot, then keep it alive — Neon drops idle
// connections, which otherwise makes the first request after idle slow/fail.
void prisma.$connect().then(() => logger.info('database connection warmed'));
const keepWarm = setInterval(() => {
    void prisma.$queryRaw`SELECT 1`.catch((err: unknown) =>
        logger.warn({ err }, 'db keep-warm ping failed'));
}, 60_000);
keepWarm.unref();

// The checkout sweep (docs/orders/checkout-sweep.md): every minute, release
// stock holds that expired and cancel orders left unpaid past the grace
// period. Skips a tick while the previous run is still going; safe on every
// instance because each write is guarded. CHECKOUT_SWEEP_INTERVAL_SECONDS=0
// turns this off in favour of an external cron running `jobs:checkout-sweep`.
if (env.CHECKOUT_SWEEP_INTERVAL_SECONDS > 0) {
    let sweeping = false;
    const checkoutSweep = setInterval(() => {
        if (sweeping) return;
        sweeping = true;
        bootstrapped
            .runCheckoutSweep()
            .catch((err: unknown) => logger.error({ err }, 'checkout sweep failed'))
            .finally(() => {
                sweeping = false;
            });
    }, env.CHECKOUT_SWEEP_INTERVAL_SECONDS * 1000);
    checkoutSweep.unref();
}

// The quarterly royalty payout (docs/finance/royalty-lifecycle.md): checks
// hourly, and in the first week of each quarter runs the payout for the quarter
// that just ended — once per process. It only creates the payout batches;
// approving and paying them stay with finance. Safe on every instance and on
// restart: one live batch per payee, currency and quarter.
// ROYALTY_PAYOUT_CHECK_INTERVAL_SECONDS=0 turns this off in favour of an
// external cron running `jobs:royalty-quarterly-payout`.
if (env.ROYALTY_PAYOUT_CHECK_INTERVAL_SECONDS > 0) {
    const payoutTrigger = createQuarterlyPayoutTrigger({
        run: (input) => bootstrapped.runQuarterlyPayouts(input),
        logger,
    });
    const runPayoutCheck = () => void payoutTrigger.tick();
    // First check shortly after boot, so a deploy on day 1 does not wait an hour.
    setTimeout(runPayoutCheck, 30_000).unref();
    setInterval(runPayoutCheck, env.ROYALTY_PAYOUT_CHECK_INTERVAL_SECONDS * 1000).unref();
}

function shutdown(signal: string): void {
    logger.info({ signal }, "shutting down");
    server.close(() => {
        Promise.allSettled([
            bootstrapped.stopCaches(),
            prisma.$disconnect(),
            leadsPrisma.$disconnect(),
        ])
            .catch((error: unknown) => logger.error({ err: error }, "prisma disconnect failed"))
            .finally(() => process.exit(0));
    });
    // Force-exit if connections refuse to drain.
    setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
