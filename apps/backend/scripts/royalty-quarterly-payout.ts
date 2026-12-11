/**
 * The quarterly artist payout run, for an external scheduler.
 *
 *   pnpm jobs:royalty-quarterly-payout                     ← the last quarter that has ended
 *   pnpm jobs:royalty-quarterly-payout --quarter 2026-Q4   ← a named quarter (must have ended)
 *   pnpm jobs:royalty-quarterly-payout --dry-run           ← preview the batches; writes nothing
 *
 * Run it on day 1 of each quarter (calendar quarters, UTC), e.g.:
 *
 *   0 6 1 1,4,7,10 *  cd /app && pnpm jobs:royalty-quarterly-payout
 *
 * What it does (FinanceModule.quarterly, see docs/finance/royalty-lifecycle.md):
 *   1. Catch-up accrual: every settled sale paid before the cutoff gets its
 *      royalty if it has none yet (a missed payment event, or an order paid
 *      before royalties moved from the claim to the sale).
 *   2. Schedules one payout per payee and currency: sales whose 30-day return
 *      window closed before the quarter's cutoff, net of returns, less any
 *      deduction for a late return. Sales still inside the window wait for the
 *      next quarter.
 *
 * It never approves or pays: finance does that per batch in the admin API.
 * Safe to run twice: a quarter already scheduled for a payee is skipped.
 * Exit code 1 on failure, so the scheduler can alert.
 */
import { config } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Same env loading as src/index.ts, before anything reads it.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../');
config({ path: resolve(root, '.env.local') });
config({ path: resolve(root, '.env') });

const { prisma } = await import('@hitbox/database');
const { logger } = await import('@hitbox/shared');
const { bootstrap } = await import('../src/bootstrap');

const args = process.argv.slice(2);
const quarterIndex = args.indexOf('--quarter');
const quarter = quarterIndex >= 0 ? args[quarterIndex + 1] : undefined;
const dryRun = args.includes('--dry-run');

try {
    const result = await bootstrap().runQuarterlyPayouts({
        ...(quarter ? { quarter } : {}),
        dryRun,
    });
    console.log(
        `${result.period.label}${dryRun ? ' (dry run)' : ''}: ` +
        `checked ${result.catchUp.ordersChecked} order(s), accrued ${result.catchUp.entriesAccrued} missing royalty entr(ies), ` +
        `scheduled ${result.scheduled.length} payout(s), skipped ${result.skipped.length}`,
    );
    for (const payout of result.scheduled) {
        console.log(`  ${payout.payee.name ?? payout.payee.artistId ?? payout.payee.organizationId}  ${payout.amount} ${payout.currency}  (${payout.entryCount} entries)`);
    }
    for (const skip of result.skipped) {
        console.log(`  skipped ${skip.payeeId}: ${skip.reason}`);
    }
} catch (err) {
    logger.error({ err }, 'quarterly royalty payout run failed');
    process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
