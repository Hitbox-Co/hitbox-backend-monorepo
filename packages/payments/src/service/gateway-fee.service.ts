import type { PaymentTransaction } from '@hitbox/database';
import type { Logger } from 'pino';
import type { IFinancePostings } from '../domain/interfaces/finance-postings.interface';
import type { IOrderLedger } from '../domain/interfaces/order-ledger.interface';
import type { IPaymentGateway, PaymentFee } from '../domain/interfaces/payment-gateway.interface';
import type { GatewayConfigRepository } from '../repository/gateway-config.repository';
import type { PaymentRepository } from '../repository/payment.repository';

export interface GatewayFeeServiceDeps {
    payments: PaymentRepository;
    gatewayConfigs: GatewayConfigRepository;
    orders: Pick<IOrderLedger, 'findOrderSummary'>;
    finance: Pick<IFinancePostings, 'postGatewayFee' | 'gatewayFeesPosted'>;
    gateway?: IPaymentGateway | undefined;
    logger: Logger;
}

/**
 * - POSTED: the fee was booked now.
 * - ALREADY_POSTED: it was booked before; the provider was not asked again.
 * - NOT_READY: the provider has not worked out the fee yet (`charge.updated` will bring it).
 * - SKIPPED: not a settled Stripe payment, or no gateway / configuration to ask with.
 * - FAILED: the provider could not be asked. Logged; the next event or the backfill retries.
 */
export type GatewayFeeOutcome = 'POSTED' | 'ALREADY_POSTED' | 'NOT_READY' | 'SKIPPED' | 'FAILED';

export interface GatewayFeeResult {
    transactionId: string;
    orderId: string;
    outcome: GatewayFeeOutcome;
    fee: PaymentFee | null;
    error?: string;
}

/**
 * Books what Stripe kept for processing each payment.
 *
 * The fee is not in any payment webhook: Stripe records it on the charge's
 * balance transaction, which can even appear a little after the payment
 * succeeded. So after settlement (and on `charge.updated`, which Stripe sends
 * once the balance transaction exists) this asks Stripe for it and books it
 * in the finance ledger as its own GATEWAY_FEE entry, one per payment.
 *
 * Never throws: a fee that could not be fetched must not fail the webhook that
 * settled the order. The backfill (`pnpm jobs:backfill-gateway-fees`) picks up
 * anything missed.
 */
export class GatewayFeeService {
    constructor(private readonly deps: GatewayFeeServiceDeps) { }

    /**
     * `gatewayRef` overrides the transaction's own: a charge event names the
     * charge (ch_…) while the transaction may hold the PaymentIntent (pi_…).
     */
    async recordFor(
        transaction: PaymentTransaction,
        options: { gatewayRef?: string | null; dryRun?: boolean } = {},
    ): Promise<GatewayFeeResult> {
        const result = (outcome: GatewayFeeOutcome, fee: PaymentFee | null = null, error?: string): GatewayFeeResult => ({
            transactionId: transaction.id,
            orderId: transaction.orderId,
            outcome,
            fee,
            ...(error ? { error } : {}),
        });

        const ref = options.gatewayRef ?? transaction.gatewayRef;
        const gateway = this.deps.gateway;
        if (transaction.status !== 'SUCCEEDED' || transaction.gateway !== 'STRIPE' || !ref || !gateway?.getPaymentFee) {
            return result('SKIPPED');
        }

        try {
            const posted = await this.deps.finance.gatewayFeesPosted([transaction.id]);
            if (posted.has(transaction.id)) return result('ALREADY_POSTED');

            const order = await this.deps.orders.findOrderSummary(transaction.orderId);
            const config = await this.deps.gatewayConfigs.resolve({
                gateway: transaction.gateway,
                organizationId: order?.organizationId ?? null,
            });
            if (!config) return result('SKIPPED', null, 'no active payment configuration');

            const fee = await gateway.getPaymentFee({ paymentGatewayRef: ref, credentialsRef: config.credentialsRef });
            if (!fee) return result('NOT_READY');
            if (fee.currency !== String(transaction.currency).toUpperCase()) {
                // The adapter converts into the charge currency, which must be
                // the order's. Anything else would book a fee in the wrong currency.
                return result('FAILED', fee, `fee is in ${fee.currency} but the payment is in ${transaction.currency}`);
            }
            if (options.dryRun) return result('POSTED', fee);

            const converted = fee.exchangeRate
                ? ` (${fee.settlementAmount} ${fee.settlementCurrency} at ${fee.exchangeRate})`
                : '';
            await this.deps.finance.postGatewayFee({
                orderId: transaction.orderId,
                paymentTransactionId: transaction.id,
                amount: fee.amount,
                currency: fee.currency,
                description: `Stripe processing fee${converted} · ${fee.balanceTransactionId}`.slice(0, 500),
            });
            this.deps.logger.info(
                { transactionId: transaction.id, orderId: transaction.orderId, fee: fee.amount, currency: fee.currency },
                'payment processing fee booked',
            );
            return result('POSTED', fee);
        } catch (error) {
            const message = (error as Error).message;
            this.deps.logger.warn(
                { transactionId: transaction.id, orderId: transaction.orderId, err: message },
                'could not book the payment processing fee — the backfill will retry',
            );
            return result('FAILED', null, message);
        }
    }

    /**
     * Books the fee for every settled Stripe payment that has none yet.
     * `dryRun` asks Stripe but writes nothing.
     */
    async backfill(input: { dryRun: boolean; pageSize?: number }): Promise<GatewayFeeResult[]> {
        const results: GatewayFeeResult[] = [];
        const take = input.pageSize ?? 100;
        let afterId: string | null = null;
        for (;;) {
            const page = await this.deps.payments.listSettledStripe({ afterId, take });
            if (page.length === 0) break;
            const posted = await this.deps.finance.gatewayFeesPosted(page.map((t) => t.id));
            for (const transaction of page) {
                if (posted.has(transaction.id)) continue;
                results.push(await this.recordFor(transaction, { dryRun: input.dryRun }));
            }
            afterId = page[page.length - 1]!.id;
            if (page.length < take) break;
        }
        return results;
    }
}
