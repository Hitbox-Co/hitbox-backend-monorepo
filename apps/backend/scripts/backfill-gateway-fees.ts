/**
 * One-off backfill: books Stripe's processing fee for settled payments that
 * have none in the finance ledger.
 *
 *   pnpm jobs:backfill-gateway-fees            ← dry run: asks Stripe, lists the fees, writes nothing
 *   pnpm jobs:backfill-gateway-fees --apply    ← books them
 *
 * Until the fix in docs/finance/payments-and-webhooks.md ("Processing fees"),
 * the webhook read the fee from a field Stripe never sends, so every live sale
 * was booked with no fee. This asks Stripe for each payment's balance
 * transaction and books the fee as a GATEWAY_FEE entry, exactly as the webhook
 * now does after settlement.
 *
 * Safe to run twice: one fee per payment (posting key `gateway-fee:<transaction id>`).
 * Needs the same Stripe key the server uses.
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
    const results = await bootstrap().backfillGatewayFees({ dryRun: !apply });
    console.log(`${results.length} settled payment(s) with no fee booked${apply ? '' : ' (dry run)'}:`);
    for (const r of results) {
        const fee = r.fee
            ? `${r.fee.amount} ${r.fee.currency}${r.fee.exchangeRate ? ` (${r.fee.settlementAmount} ${r.fee.settlementCurrency})` : ''}`
            : '—';
        const outcome = r.outcome === 'POSTED' && !apply ? 'WOULD POST' : r.outcome;
        console.log(`  order ${r.orderId}  ${fee}  ${outcome}${r.error ? `  ${r.error}` : ''}`);
    }
    const toPost = results.filter((r) => r.outcome === 'POSTED').length;
    if (!apply && toPost > 0) console.log(`Run again with --apply to book ${toPost} fee(s).`);
    if (results.some((r) => r.outcome === 'NOT_READY')) {
        console.log('NOT_READY: Stripe has not worked out that fee yet; it is booked when Stripe sends charge.updated, or on a later run.');
    }
} catch (err) {
    logger.error({ err }, 'gateway fee backfill failed');
    process.exitCode = 1;
} finally {
    await prisma.$disconnect();
}
