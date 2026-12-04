import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { jurisdictionFor } from '../src/domain/jurisdiction';
import { calculateInclusiveInvoice } from '../src/domain/tax-calculation';
import { TaxQuoteService } from '../src/service/tax-quote.service';

/**
 * The checkout quote and the invoice must print the same numbers. The quote
 * service is built on the invoice's own functions, so these tests pin that:
 * the same price and rate give the same split.
 */

const row = (over: Record<string, unknown> = {}) => ({
    id: 'tc-1',
    productId: null,
    countryCode: 'IN',
    stateCode: null,
    taxType: 'GST',
    taxRate: new Prisma.Decimal('12.000'),
    hsnCode: '9706',
    sacCode: null,
    effectiveFrom: new Date('2026-04-01T00:00:00Z'),
    effectiveTo: null,
    ...over,
});

function service(rows: unknown[], taxable = true) {
    const configurations = {
        findCandidates: jest.fn(async () => rows),
        hasTaxableConfiguration: jest.fn(async () => taxable),
    };
    return { quoter: new TaxQuoteService(configurations as never), configurations };
}

describe('TaxQuoteService.estimate', () => {
    it('matches the invoice arithmetic for an Indian price', async () => {
        const { quoter } = service([row()]);
        const quote = await quoter.estimate({
            productId: 'p1', countryCode: 'IN', stateCode: 'KA', currency: 'INR', unitPrice: '2499.00',
        });
        const invoice = calculateInclusiveInvoice([
            { description: 'x', quantity: 1, unitPrice: '2499.00', taxRate: '12.000' },
        ]);

        expect(quote).toMatchObject({
            countryCode: 'IN', taxType: 'GST', taxRate: '12.000',
            subtotal: invoice.subtotal, taxAmount: invoice.taxAmount, totalAmount: invoice.totalAmount,
        });
        expect(quote.totalAmount).toBe('2499.00');
    });

    it('picks the state rate over the country default, like the invoice does', async () => {
        const { quoter } = service([
            row({ id: 'us', countryCode: 'US', taxType: 'SALES_TAX', taxRate: new Prisma.Decimal('5.000'), hsnCode: null }),
            row({ id: 'ca', countryCode: 'US', stateCode: 'CA', taxType: 'SALES_TAX', taxRate: new Prisma.Decimal('8.625'), hsnCode: null }),
        ]);
        const quote = await quoter.estimate({
            productId: 'p1', countryCode: 'US', stateCode: 'CA', currency: 'USD', unitPrice: '27.16',
        });
        expect(quote).toMatchObject({ stateCode: 'CA', taxRate: '8.625', subtotal: '25.00', taxAmount: '2.16', totalAmount: '27.16' });
    });

    it('with no billing address uses the currency fallback country', async () => {
        const { quoter, configurations } = service([row()]);
        const quote = await quoter.estimate({
            productId: 'p1', countryCode: null, stateCode: null, currency: 'INR', unitPrice: '100.00',
        });
        expect(configurations.findCandidates).toHaveBeenCalledWith(expect.objectContaining({ countryCode: 'IN' }));
        expect(quote.countryCode).toBe('IN');
    });

    it('with no configured rate nothing is split out and taxType is null', async () => {
        const { quoter } = service([]);
        const quote = await quoter.estimate({
            productId: 'p1', countryCode: 'GB', stateCode: null, currency: 'GBP', unitPrice: '30.00',
        });
        expect(quote).toMatchObject({ taxType: null, taxRate: '0.000', subtotal: '30.00', taxAmount: '0.00', totalAmount: '30.00' });
    });
});

describe('TaxQuoteService.taxedByDefault', () => {
    it('asks about the fallback country of the currency', async () => {
        const { quoter, configurations } = service([], true);
        await expect(quoter.taxedByDefault({ productId: 'p1', currency: 'USD' })).resolves.toBe(true);
        expect(configurations.hasTaxableConfiguration).toHaveBeenCalledWith(expect.objectContaining({ countryCode: 'US' }));
    });
});

describe('jurisdictionFor', () => {
    it('billing country wins, upper-cased; else the currency decides', () => {
        expect(jurisdictionFor('gb', 'INR')).toBe('GB');
        expect(jurisdictionFor(null, 'INR')).toBe('IN');
        expect(jurisdictionFor(undefined, 'GBP')).toBe('US');
    });
});

describe('TaxQuoteService: HSN code and rule id for the snapshot', () => {
    it('estimate reports the HSN code and the configuration it came from', async () => {
        const { quoter } = service([row({ id: 'tc-12', hsnCode: '4911' })]);
        const quote = await quoter.estimate({ productId: 'p1', countryCode: 'IN', stateCode: null, currency: 'INR', unitPrice: '1120.00' });
        expect(quote).toMatchObject({ hsnCode: '4911', configurationId: 'tc-12' });
    });

    it('with no rate configured both are null', async () => {
        const { quoter } = service([]);
        const quote = await quoter.estimate({ productId: 'p1', countryCode: 'IN', stateCode: null, currency: 'INR', unitPrice: '1120.00' });
        expect(quote).toMatchObject({ taxType: null, taxAmount: '0.00', hsnCode: null, configurationId: null });
    });
});

describe('TaxQuoteService.quoteLines', () => {
    it('taxes each line independently, on the line\'s whole price (unit price x quantity)', async () => {
        const configurations = {
            findCandidates: jest.fn(async (t: { productId: string }) => [
                row(t.productId === 'poster'
                    ? { id: 'tc-12', productId: 'poster', taxRate: new Prisma.Decimal('12.000'), hsnCode: '4911' }
                    : { id: 'tc-18', productId: 'tee', taxRate: new Prisma.Decimal('18.000'), hsnCode: '6109' }),
            ]),
            hasTaxableConfiguration: jest.fn(async () => true),
        };
        const quoter = new TaxQuoteService(configurations as never);
        const lines = await quoter.quoteLines({
            countryCode: 'IN', stateCode: 'KA', currency: 'INR',
            lines: [
                { productId: 'poster', unitPrice: '1120.00', quantity: 2 },
                { productId: 'tee', unitPrice: '2499.00', quantity: 1 },
            ],
        });

        expect(lines).toEqual([
            { taxType: 'GST', taxRate: '12.000', taxAmount: '240.00', hsnCode: '4911', configurationId: 'tc-12' },
            { taxType: 'GST', taxRate: '18.000', taxAmount: '381.20', hsnCode: '6109', configurationId: 'tc-18' },
        ]);
        // Same answer as the invoice would give for the same line.
        const invoice = calculateInclusiveInvoice([
            { description: 'poster', quantity: 2, unitPrice: '1120.00', taxRate: '12.000' },
        ]);
        expect(lines[0]!.taxAmount).toBe(invoice.taxAmount);
    });

    it('returns one snapshot per line, in the same order, and a line with no rate has none', async () => {
        const configurations = {
            findCandidates: jest.fn(async (t: { productId: string }) => (t.productId === 'taxed' ? [row({ id: 'tc-1' })] : [])),
            hasTaxableConfiguration: jest.fn(async () => true),
        };
        const quoter = new TaxQuoteService(configurations as never);
        const lines = await quoter.quoteLines({
            countryCode: 'IN', stateCode: null, currency: 'INR',
            lines: [
                { productId: 'untaxed', unitPrice: '100.00', quantity: 1 },
                { productId: 'taxed', unitPrice: '112.00', quantity: 1 },
            ],
        });
        expect(lines[0]).toMatchObject({ taxType: null, taxRate: '0.000', taxAmount: '0.00', hsnCode: null, configurationId: null });
        expect(lines[1]).toMatchObject({ taxType: 'GST', taxAmount: '12.00', configurationId: 'tc-1' });
    });

    it('uses the billing jurisdiction, falling back on the currency', async () => {
        const { quoter, configurations } = service([row()]);
        await quoter.quoteLines({ countryCode: null, stateCode: null, currency: 'USD', lines: [{ productId: 'p', unitPrice: '10.00', quantity: 1 }] });
        expect(configurations.findCandidates).toHaveBeenCalledWith(expect.objectContaining({ countryCode: 'US' }));
    });
});
