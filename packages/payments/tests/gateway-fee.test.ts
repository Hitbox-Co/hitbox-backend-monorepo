import { createHmac } from 'node:crypto';
import { describe, expect, it, jest } from '@jest/globals';
import { createStripeGateway, feeOfCharge } from '../src/adapters/stripe-gateway';
import { fromMinorUnits } from '../src/domain/minor-units';
import { GatewayFeeService } from '../src/service/gateway-fee.service';
import { WebhookService } from '../src/service/webhook.service';

/**
 * Stripe's processing fee: fetched from the charge's balance transaction and
 * booked as its own GATEWAY_FEE entry. docs/finance/payments-and-webhooks.md.
 * The $305.00 → $9.15 payment is the one seen on dev.
 */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;

const charge = (bt: unknown, currency = 'usd') => ({ id: 'ch_1', object: 'charge', currency, balance_transaction: bt });
const btUsd = { id: 'txn_1', fee: 915, currency: 'usd', exchange_rate: null };

describe('fromMinorUnits', () => {
    it('formats without floats', () => {
        expect(fromMinorUnits(915, 'USD')).toBe('9.15');
        expect(fromMinorUnits(30500, 'USD')).toBe('305.00');
        expect(fromMinorUnits(5, 'INR')).toBe('0.05');
        expect(fromMinorUnits(500, 'JPY')).toBe('500');
    });
});

describe('feeOfCharge', () => {
    it('reads the fee off the balance transaction', () => {
        expect(feeOfCharge(charge(btUsd))).toEqual({
            amount: '9.15', currency: 'USD', settlementAmount: '9.15', settlementCurrency: 'USD',
            exchangeRate: null, balanceTransactionId: 'txn_1',
        });
    });

    it('converts a fee booked in another settlement currency into the charge currency', () => {
        // Charged ₹2499 to an account settling in USD at 0.012: fee $2.10 → ₹175.00.
        const fee = feeOfCharge(charge({ id: 'txn_2', fee: 210, currency: 'usd', exchange_rate: 0.012 }, 'inr'));
        expect(fee).toMatchObject({ amount: '175.00', currency: 'INR', settlementAmount: '2.10', settlementCurrency: 'USD', exchangeRate: '0.012' });
    });

    it('is null while the balance transaction does not exist or is not expanded', () => {
        expect(feeOfCharge(charge(null))).toBeNull();
        expect(feeOfCharge(charge('txn_1'))).toBeNull();
    });
});

describe('StripeGateway.getPaymentFee', () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const gateway = (body: unknown) => createStripeGateway({
        resolveSecretKey: () => 'sk_test_abc',
        fetch: (async (url: string, init: RequestInit) => {
            calls.push({ url, init });
            return new Response(JSON.stringify(body), { status: 200 });
        }) as never,
    });

    it('GETs the PaymentIntent with its latest charge and balance transaction expanded', async () => {
        calls.length = 0;
        const fee = await gateway({ id: 'pi_1', latest_charge: charge(btUsd) }).getPaymentFee!({ paymentGatewayRef: 'pi_1', credentialsRef: 'ref' });
        expect(fee?.amount).toBe('9.15');
        expect(calls[0]!.url).toBe('https://api.stripe.com/v1/payment_intents/pi_1?expand[]=latest_charge.balance_transaction');
        expect(calls[0]!.init.method).toBe('GET');
        expect(calls[0]!.init.body).toBeUndefined();
    });

    it('GETs a charge directly for a ch_ reference', async () => {
        calls.length = 0;
        await gateway(charge(btUsd)).getPaymentFee!({ paymentGatewayRef: 'ch_1', credentialsRef: 'ref' });
        expect(calls[0]!.url).toBe('https://api.stripe.com/v1/charges/ch_1?expand[]=balance_transaction');
    });

    it('is null when the intent has no charge yet', async () => {
        await expect(gateway({ id: 'pi_1', latest_charge: null }).getPaymentFee!({ paymentGatewayRef: 'pi_1', credentialsRef: 'ref' }))
            .resolves.toBeNull();
    });
});

const TX = { id: 'txn-1', orderId: 'order-1', status: 'SUCCEEDED', gateway: 'STRIPE', gatewayRef: 'pi_1', currency: 'USD' };

function buildFees(opts: { fee?: unknown; posted?: string[]; getFee?: jest.Mock; transactions?: unknown[] } = {}) {
    const posted = new Set(opts.posted ?? []);
    const finance = {
        gatewayFeesPosted: jest.fn(async (ids: string[]) => new Set(ids.filter((id) => posted.has(id)))),
        postGatewayFee: jest.fn(async (input: { paymentTransactionId: string }) => {
            posted.add(input.paymentTransactionId);
            return { posted: true, entryId: 'fle-1' };
        }),
    };
    const getPaymentFee = opts.getFee ?? jest.fn(async () => (opts.fee === undefined ? feeOfCharge(charge(btUsd)) : opts.fee));
    const service = new GatewayFeeService({
        payments: {
            listSettledStripe: jest.fn(async ({ afterId }: { afterId: string | null }) => (afterId ? [] : (opts.transactions ?? [TX]))),
        } as never,
        gatewayConfigs: { resolve: jest.fn(async () => ({ credentialsRef: 'secrets://stripe/platform' })) } as never,
        orders: { findOrderSummary: jest.fn(async () => ({ organizationId: null })) } as never,
        finance,
        gateway: { name: 'STRIPE', createCharge: jest.fn(), createRefund: jest.fn(), getPaymentFee } as never,
        logger: silentLogger,
    });
    return { service, finance, getPaymentFee };
}

describe('GatewayFeeService.recordFor', () => {
    it('books Stripe’s fee as its own entry', async () => {
        const { service, finance } = buildFees();
        await expect(service.recordFor(TX as never)).resolves.toMatchObject({ outcome: 'POSTED' });
        expect(finance.postGatewayFee).toHaveBeenCalledWith(expect.objectContaining({
            orderId: 'order-1', paymentTransactionId: 'txn-1', amount: '9.15', currency: 'USD',
        }));
    });

    it('does not ask Stripe again once the fee is booked', async () => {
        const { service, getPaymentFee } = buildFees({ posted: ['txn-1'] });
        await expect(service.recordFor(TX as never)).resolves.toMatchObject({ outcome: 'ALREADY_POSTED' });
        expect(getPaymentFee).not.toHaveBeenCalled();
    });

    it('waits when Stripe has no fee yet, and skips a payment that has not settled', async () => {
        const notReady = buildFees({ fee: null });
        await expect(notReady.service.recordFor(TX as never)).resolves.toMatchObject({ outcome: 'NOT_READY' });
        expect(notReady.finance.postGatewayFee).not.toHaveBeenCalled();

        const pending = buildFees();
        await expect(pending.service.recordFor({ ...TX, status: 'PENDING' } as never)).resolves.toMatchObject({ outcome: 'SKIPPED' });
    });

    it('never throws when Stripe cannot be reached', async () => {
        const { service, finance } = buildFees({ getFee: jest.fn(async () => { throw new Error('UNREACHABLE'); }) });
        await expect(service.recordFor(TX as never)).resolves.toMatchObject({ outcome: 'FAILED', error: 'UNREACHABLE' });
        expect(finance.postGatewayFee).not.toHaveBeenCalled();
    });

    it('refuses a fee in another currency than the payment', async () => {
        const { service, finance } = buildFees({ fee: { ...feeOfCharge(charge(btUsd))!, currency: 'INR' } });
        await expect(service.recordFor(TX as never)).resolves.toMatchObject({ outcome: 'FAILED' });
        expect(finance.postGatewayFee).not.toHaveBeenCalled();
    });

    it('uses the reference the event names (a charge) over the stored PaymentIntent', async () => {
        const { service, getPaymentFee } = buildFees();
        await service.recordFor(TX as never, { gatewayRef: 'ch_1' });
        expect(getPaymentFee).toHaveBeenCalledWith(expect.objectContaining({ paymentGatewayRef: 'ch_1' }));
    });
});

describe('GatewayFeeService.backfill', () => {
    const TX2 = { ...TX, id: 'txn-2', orderId: 'order-2' };

    it('a dry run asks Stripe for the missing fees and writes nothing', async () => {
        const { service, finance, getPaymentFee } = buildFees({ posted: ['txn-1'], transactions: [TX, TX2] });
        const results = await service.backfill({ dryRun: true });
        expect(results.map((r) => [r.transactionId, r.outcome])).toEqual([['txn-2', 'POSTED']]);
        expect(getPaymentFee).toHaveBeenCalledTimes(1);
        expect(finance.postGatewayFee).not.toHaveBeenCalled();
    });

    it('books them, and a second run finds nothing to do', async () => {
        const { service, finance } = buildFees({ transactions: [TX, TX2] });
        await service.backfill({ dryRun: false });
        expect(finance.postGatewayFee).toHaveBeenCalledTimes(2);
        await expect(service.backfill({ dryRun: false })).resolves.toEqual([]);
    });
});

describe('webhook → fee', () => {
    const SECRET = 'whsec_test';
    const sign = (body: string) => {
        const t = Math.floor(Date.now() / 1000);
        return `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${body}`).digest('hex')}`;
    };
    const send = (service: WebhookService, id: string, type: string, object: unknown) => {
        const body = JSON.stringify({ id, type, created: Math.floor(Date.now() / 1000), data: { object } });
        return service.handleStripe({ rawBody: body, signatureHeader: sign(body) });
    };
    const build = () => {
        const recordFor = jest.fn(async () => ({}));
        const seen = new Set<string>();
        const service = new WebhookService({
            webhooks: {
                record: jest.fn(async (data: { id: string }) => ({ event: data, created: !seen.has(data.id) && !!seen.add(data.id) })),
                markProcessed: jest.fn(async () => undefined),
                markFailed: jest.fn(async () => undefined),
            } as never,
            payments: {
                findById: jest.fn(async () => TX),
                findByGatewayRef: jest.fn(async (ref: string) => (ref === 'pi_1' ? TX : null)),
            } as never,
            paymentService: { settle: jest.fn(async () => ({ settled: true })), fail: jest.fn() } as never,
            refunds: {} as never,
            disputes: {} as never,
            fees: { recordFor } as never,
            signingSecret: SECRET,
            toleranceSeconds: 300,
            logger: silentLogger,
        });
        return { service, recordFor };
    };

    it('books the fee after settling a payment', async () => {
        const { service, recordFor } = build();
        await send(service, 'evt_1', 'payment_intent.succeeded', { id: 'pi_1', metadata: { paymentTransactionId: 'txn-1' } });
        expect(recordFor).toHaveBeenCalledWith(TX, { gatewayRef: 'pi_1' });
    });

    it('books it on charge.updated once the balance transaction exists, found through payment_intent', async () => {
        const { service, recordFor } = build();
        await send(service, 'evt_2', 'charge.updated', { id: 'ch_1', payment_intent: 'pi_1', balance_transaction: 'txn_1', metadata: {} });
        expect(recordFor).toHaveBeenCalledWith(TX, { gatewayRef: 'ch_1' });
    });

    it('ignores charge.updated before the balance transaction exists', async () => {
        const { service, recordFor } = build();
        await send(service, 'evt_3', 'charge.updated', { id: 'ch_1', payment_intent: 'pi_1', balance_transaction: null, metadata: {} });
        expect(recordFor).not.toHaveBeenCalled();
    });
});
