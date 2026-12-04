import { describe, expect, it, jest } from '@jest/globals';
import { InvoiceService } from '../src/service/invoice.service';
import type { InvoiceableOrder } from '../src/domain/interfaces/invoiceable-order.port';

/**
 * One invoice per order, one line per order line, each line taxed at the rate
 * for its own product. Collaborators are faked; the arithmetic is the real one.
 */

const silentLogger = { info: () => undefined, warn: () => undefined, error: jest.fn(), debug: () => undefined } as never;

const config = (id: string, productId: string | null, rate: string, hsn: string) => ({
    id, productId, countryCode: 'IN', stateCode: null, taxType: 'GST', taxRate: { toString: () => rate },
    hsnCode: hsn, sacCode: null, effectiveFrom: new Date('2020-01-01'), effectiveTo: null,
});

const baseOrder: InvoiceableOrder = {
    orderId: 'o1', buyerId: 'u1', organizationId: 'org1',
    productId: 'p-tee', skuId: null, productName: 'Tee', quantity: 1, unitPrice: '2240.00', amount: '2240.00',
    currency: 'INR', status: 'PAID', placedAt: new Date('2026-12-04T09:00:00Z'),
    customerName: 'Asha', customerEmail: 'asha@example.com',
    billingAddress: { lines: ['1 MG Road'], city: 'Bengaluru', state: 'KA', postalCode: '560001', countryCode: 'IN' },
};

function build(order: InvoiceableOrder, configs: Record<string, ReturnType<typeof config>[]>) {
    let built: { invoice: Record<string, any>; lines: Record<string, any>[] } | null = null;
    const invoices = {
        findByOrderId: jest.fn(async () => null),
        createWithNumber: jest.fn(async ({ build }: { build: (n: number) => any }) => {
            built = build(1);
            return { id: 'inv1', invoiceNumber: built!.invoice.invoiceNumber, taxRate: { toString: () => '12' }, totalAmount: { toString: () => built!.invoice.totalAmount }, currency: 'INR', ...built!.invoice, lines: built!.lines };
        }),
    };
    const publish = jest.fn();
    const service = new InvoiceService({
        invoices: invoices as never,
        configurations: { findCandidates: jest.fn(async (t: { productId: string }) => configs[t.productId] ?? []) } as never,
        orders: { findById: jest.fn(async () => order) },
        storage: null,
        renderer: {} as never,
        suppliers: new Map([['IN', { countryCode: 'IN', legalName: 'HitBox Pvt Ltd', addressLines: ['Bengaluru'], gstin: '29ABCDE1234F1Z5' }]]),
        eventBus: { publish } as never,
        audit: { record: jest.fn(async () => undefined) } as never,
        logger: silentLogger,
    });
    return { service, invoices, get built() { return built!; }, publish };
}

describe('InvoiceService.issueForOrder: multi-line orders', () => {
    const order: InvoiceableOrder = {
        ...baseOrder,
        amount: '4739.00', // 2 × 1120.00 (12%) + 2499.00 (18%)
        lines: [
            { productId: 'p-poster', skuId: null, productName: 'Poster', quantity: 2, unitPrice: '1120.00' },
            { productId: 'p-tee', skuId: 'sku-9', productName: 'Tee', quantity: 1, unitPrice: '2499.00' },
        ],
    };
    const configs = {
        'p-poster': [config('c1', 'p-poster', '12', '4911')],
        'p-tee': [config('c2', 'p-tee', '18', '6109')],
    };

    it('issues ONE invoice with one line per order line', async () => {
        const t = build(order, configs);
        await t.service.issueForOrder({ orderId: 'o1' } as never);

        expect(t.invoices.createWithNumber).toHaveBeenCalledTimes(1);
        expect(t.built.lines).toHaveLength(2);
        expect(t.built.lines.map((l) => l.description)).toEqual(['Poster', 'Tee']);
        expect(t.built.lines.map((l) => l.quantity)).toEqual([2, 1]);
        expect(t.built.invoice.orderId).toBe('o1');
    });

    it('taxes each line at the rate and HSN code of its own product', async () => {
        const t = build(order, configs);
        await t.service.issueForOrder({ orderId: 'o1' } as never);

        const [poster, tee] = t.built.lines;
        expect(poster).toMatchObject({ productId: 'p-poster', hsnCode: '4911', unitPrice: '1000.00', lineSubtotal: '2000.00', lineTotal: '2240.00' }); // unit price shown net of tax
        expect(String(poster!.taxRate)).toBe('12.000');
        expect(poster!.taxAmount).toBe('240.00'); // 2240 − 2240/1.12
        expect(tee).toMatchObject({ productId: 'p-tee', skuId: 'sku-9', hsnCode: '6109', lineTotal: '2499.00' });
        expect(String(tee!.taxRate)).toBe('18.000');
        expect(tee!.taxAmount).toBe('381.20'); // 2499 − 2499/1.18
    });

    it('the invoice total is exactly what was charged, and tax is the sum of the lines', async () => {
        const t = build(order, configs);
        await t.service.issueForOrder({ orderId: 'o1' } as never);

        expect(t.built.invoice.totalAmount).toBe('4739.00');
        const cents = (v: string) => Math.round(Number(v) * 100);
        const taxSum = t.built.lines.reduce((s, l) => s + cents(l.taxAmount), 0);
        const lineSum = t.built.lines.reduce((s, l) => s + cents(l.lineTotal), 0);
        expect(cents(t.built.invoice.taxAmount)).toBe(taxSum);
        expect(lineSum).toBe(cents(t.built.invoice.totalAmount));
        expect(cents(t.built.invoice.subtotal) + cents(t.built.invoice.taxAmount)).toBe(cents(t.built.invoice.totalAmount));
        expect(t.built.invoice.currency).toBe('INR');
    });

    it('a basket with different rates has no single header rate or HSN code', async () => {
        const t = build(order, configs);
        await t.service.issueForOrder({ orderId: 'o1' } as never);
        expect(t.built.invoice.hsnCode ?? null).toBeNull();
    });

    it('refuses to invoice when ANY line has no tax rate configured, issuing nothing', async () => {
        const t = build(order, { 'p-poster': [config('c1', 'p-poster', '12', '4911')] });
        await expect(t.service.issueForOrder({ orderId: 'o1' } as never)).rejects.toMatchObject({
            code: 'TAX_NO_CONFIGURATION',
        });
        expect(t.invoices.createWithNumber).not.toHaveBeenCalled();
    });

    it('is idempotent: an order that already has an invoice returns it', async () => {
        const t = build(order, configs);
        t.invoices.findByOrderId.mockResolvedValueOnce({ id: 'existing', invoiceNumber: 'INV-1' } as never);
        await expect(t.service.issueForOrder({ orderId: 'o1' } as never)).resolves.toMatchObject({ id: 'existing' });
        expect(t.invoices.createWithNumber).not.toHaveBeenCalled();
    });
});

describe('InvoiceService.issueForOrder: single-item orders are unchanged', () => {
    it('an order with no lines yields one line from the order fields', async () => {
        const t = build(baseOrder, { 'p-tee': [config('c2', 'p-tee', '12', '6109')] });
        await t.service.issueForOrder({ orderId: 'o1' } as never);

        expect(t.built.lines).toHaveLength(1);
        expect(t.built.lines[0]).toMatchObject({ description: 'Tee', quantity: 1, unitPrice: '2000.00', lineTotal: '2240.00', hsnCode: '6109' });
        expect(t.built.invoice).toMatchObject({ totalAmount: '2240.00', subtotal: '2000.00', taxAmount: '240.00', hsnCode: '6109' });
    });

    it('an order with an empty lines array also falls back to the order fields', async () => {
        const t = build({ ...baseOrder, lines: [] }, { 'p-tee': [config('c2', 'p-tee', '12', '6109')] });
        await t.service.issueForOrder({ orderId: 'o1' } as never);
        expect(t.built.lines).toHaveLength(1);
    });
});
