/**
 * One-off backfill: books cost of goods for settled orders that have none in
 * the finance ledger.
 *
 *   pnpm jobs:backfill-cost-of-goods            ← dry run: lists the costs, writes nothing
 *   pnpm jobs:backfill-cost-of-goods --apply    ← books them
 *
 * Until the fix in docs/finance/finance-revenue-ledger.md ("Cost of goods"), a
 * live sale booked its revenue but never what the items cost to make, so the
 * margin left cost out entirely. This books one COST_OF_GOODS entry per settled
 * order, at the catalog cost the royalty's net-profit basis also uses, exactly
 * as a sale now does when it settles.
 *
 * Safe to run twice: one entry per order (posting key `cogs:<orderId>`).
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

const apply = process.argv.includes('--apply');

try {
    const results = await bootstrap().backfillCostOfGoods({ dryRun: !apply });
    console.log(`${results.length} settled order(s) with no cost of goods booked${apply ? '' : ' (dry run)'}:`);
    for (const r of results) {
        const amount = r.amount ? `${r.amount} ${r.currency}` : '—';
        const outcome = r.outcome === 'POSTED' && !apply ? 'WOULD POST' : r.outcome;
        console.log(`  order ${r.orderId}  ${amount}  ${outcome}`);
    }
    const toPost = results.filter((r) => r.outcome === 'POSTED').length;
    if (!apply && toPost > 0) console.log(`Run again with --apply to book ${toPost} cost(s).`);
    if (results.some((r) => r.outcome === 'NO_COST')) {
        console.log('NO_COST: the drop has no cost of goods for that market in the catalog. Set it on the drop’s price, then run again.');
    }
} catch (err) {
    logger.error({ err }, 'cost of goods backfill failed');
    process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
