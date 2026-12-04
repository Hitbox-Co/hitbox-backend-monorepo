import { Prisma } from '@hitbox/database';
import { listBuyerOrdersQuerySchema } from '../src/dto/buyer-order.dto';
import { BuyerOrderService } from '../src/service/buyer-order.service';

/**
 * "My orders" — docs/orders/buyer-orders-api.md. The repository is faked; the
 * queries run against a real database separately.
 */

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined, debug: () => undefined } as never;
const dec = (v: string) => new Prisma.Decimal(v);
const at = (h: number) => new Date(Date.UTC(2026, 9, 20, h));

const drop = {
    id: 'drop-1', name: 'Neon Nights Tour Tee', groupCode: 'KZ-NN',
    artist: { name: 'Kaze' },
    dropImages: [{ asset: { storageRef: 'drop-images/tee.png' } }],
};

function detailRow(over: Record<string, unknown> = {}) {
    return {
        id: 'o1', publicCode: 'odr0abc', buyerId: 'buyer-1', status: 'SHIPPED',
        placedAt: at(1), paidAt: at(2), shippedAt: at(6), deliveredAt: null, quantity: 1,
        amount: dec('2499.00'), unitPrice: dec('2499.00'), currency: 'INR',
        subtotalAmount: dec('2499.00'), taxAmount: dec('267.75'), shippingAmount: dec('0.00'),
        discountAmount: dec('0.00'), refundedAmount: dec('0.00'),
        lines: [{
            id: 'l1', position: 1, quantity: 1, unitPrice: dec('2499.00'), subtotal: dec('2499.00'),
            taxRate: dec('12'), taxAmount: dec('267.75'), shippingAmount: dec('0.00'), discountAmount: dec('0.00'),
            lineTotal: dec('2499.00'), refundedAmount: dec('0.00'), snapshot: null,
            variant: { label: 'M / Black' }, drop,
        }],
        unitAssignedAt: at(4), claimId: null, claimedAt: null,
        drop,
        variant: { id: 'v1', label: 'M / Black', options: [
            { dimensionLabel: 'Size', valueLabel: 'M', hexCode: null },
            { dimensionLabel: 'Colour', valueLabel: 'Black', hexCode: '#000000' },
        ] },
        sku: { skuCode: 'KZ-NN-000014', serialNumber: 14, claimedStatus: 'UNCLAIMED', ownerId: null },
        orderAddresss: [{ usage: 'SHIPPING', recipientName: 'Asha', line1: '1 MG Road', line2: null, city: 'Bengaluru', state: 'KA', postalCode: '560001', countryCode: 'IN', phone: null }],
        inventoryReservations: [],
        paymentTransactions: [{ status: 'SUCCEEDED', amount: dec('2499.00'), failureReason: null }],
        refundRequests: [],
        shipments: [{ carrierName: 'Delhivery', trackingNumber: '1490000000123', trackingUrl: null, createdAt: at(6), deliveredAt: null, deliveredVia: null }],
        statusHistory: [
            { toStatus: 'PENDING_PAYMENT', occurredAt: at(1) }, { toStatus: 'PAID', occurredAt: at(2) },
            { toStatus: 'PROCESSING', occurredAt: at(4) }, { toStatus: 'SHIPPED', occurredAt: at(6) },
        ],
        invoice: { id: 'inv-1', invoiceNumber: 'HB/2026-27/0001', invoiceDate: at(2), totalAmount: dec('2499.00'), currency: 'INR' },
        ...over,
    };
}

function build(opts: { detail?: unknown; owner?: unknown; cancelled?: boolean } = {}) {
    const orders = {
        list: jest.fn(async () => ({ total: 1, items: [{ ...detailRow(), refundRequests: [{ id: 'r1' }] }] })),
        countByStatus: jest.fn(async () => ({ PENDING_PAYMENT: 1, SHIPPED: 2, DELIVERED: 4, CANCELLED: 1, REFUNDED: 1 })),
        findDetail: jest.fn(async () => (opts.detail === undefined ? detailRow() : opts.detail)),
        findOwner: jest.fn(async () => opts.owner ?? { buyerId: 'buyer-1', status: 'PENDING_PAYMENT', archivedAt: null }),
    };
    const writes = { cancelUnpaid: jest.fn(async () => opts.cancelled ?? true) };
    const eventBus = { publish: jest.fn(async () => undefined) };
    const service = new BuyerOrderService({
        orders: orders as never, writes: writes as never,
        mediaUrls: { publicUrl: (ref: string) => `https://cdn.example/${ref}` },
        eventBus: eventBus as never, logger: silentLogger,
    });
    return { service, orders, writes, eventBus };
}

describe('GET /orders — list', () => {
    it('filters by tab, and always returns every tab count', async () => {
        const { service, orders } = build();
        const list = await service.list('buyer-1', listBuyerOrdersQuerySchema.parse({ tab: 'active' }));

        expect(orders.list).toHaveBeenCalledWith(expect.objectContaining({
            buyerId: 'buyer-1', statuses: ['PENDING_PAYMENT', 'PAID', 'PROCESSING', 'SHIPPED'], skip: 0, take: 10,
        }));
        expect(list.counts).toEqual({ all: 9, active: 3, completed: 4, cancelled: 2 });
        expect(list.items[0]).toMatchObject({
            reference: 'odr0abc', statusLabel: 'Shipped', variantLabel: 'M / Black', amount: '2499.00',
            product: { name: 'Neon Nights Tour Tee', imageUrl: 'https://cdn.example/drop-images/tee.png', artistName: 'Kaze' },
            tracking: { carrierName: 'Delhivery', trackingNumber: '1490000000123' },
            refundInProgress: true,
        });
    });

    it('tab "all" applies no status filter', async () => {
        const { service, orders } = build();
        await service.list('buyer-1', listBuyerOrdersQuerySchema.parse({}));
        expect(orders.list).toHaveBeenCalledWith(expect.objectContaining({ statuses: null }));
    });
});

describe('GET /orders/:orderId — detail', () => {
    it('a shipped order: unit, variant options, tracking, invoice and the right actions', async () => {
        const { service } = build();
        const d = await service.get('buyer-1', 'o1');

        expect(d.unit).toEqual({ skuCode: 'KZ-NN-000014', serialNumber: 14, claimed: false, claimedAt: null });
        expect(d.variant?.options[1]).toEqual({ dimension: 'Colour', value: 'Black', hexCode: '#000000' });
        expect(d.payment).toMatchObject({ status: 'PAID', payBy: null });
        expect(d.tracking).toMatchObject({ carrierName: 'Delhivery' });
        expect(d.invoice).toMatchObject({ number: 'HB/2026-27/0001', totalAmount: '2499.00' });
        expect(d.actions).toEqual({
            canCancel: false, canResumePayment: false, canRequestRefund: true, refundBlockedReason: null,
            returnWindowEndsAt: null, canTrack: true, canDownloadInvoice: true,
        });
        expect(d.timeline.map((t) => t.status)).toEqual(['PENDING_PAYMENT', 'PAID', 'PROCESSING', 'SHIPPED']);
    });

    it('an unpaid order with a live hold can be paid or cancelled, and shows a pay-by time', async () => {
        const payBy = new Date(Date.now() + 10 * 60_000);
        const { service } = build({ detail: detailRow({
            status: 'PENDING_PAYMENT', paidAt: null, shippedAt: null, unitAssignedAt: null, shipments: [], invoice: null,
            inventoryReservations: [{ expiresAt: payBy }], paymentTransactions: [{ status: 'PENDING', amount: dec('2499.00'), failureReason: null }],
        }) });
        const d = await service.get('buyer-1', 'o1');
        expect(d.payment).toMatchObject({ status: 'AWAITING_PAYMENT', payBy: payBy.toISOString() });
        expect(d.unit).toBeNull(); // no number promised before packing
        expect(d.actions).toMatchObject({ canCancel: true, canResumePayment: true, canRequestRefund: false, refundBlockedReason: 'ORDER_NOT_REFUNDABLE' });
    });

    it('an open refund blocks another and is shown with a buyer label', async () => {
        const { service } = build({ detail: detailRow({ refundRequests: [{
            id: 'r1', status: 'AWAITING_RETURN', reasonCode: 'DEFECTIVE_ITEM', reason: 'Torn seam', amount: dec('2499.00'), currency: 'INR',
            physicalReturnRequired: true, physicalReturnConfirmedAt: null, rejectionReason: null, processedAt: null, gatewayStatus: null, createdAt: at(8),
            _count: { evidence: 2 },
        }] }) });
        const d = await service.get('buyer-1', 'o1');
        expect(d.refunds[0]).toMatchObject({ statusLabel: 'Waiting for your return', returnRequired: true, photoCount: 2, failed: false });
        expect(d.actions).toMatchObject({ canRequestRefund: false, refundBlockedReason: 'REFUND_IN_PROGRESS' });
    });

    it('claimed only when this buyer owns the unit', async () => {
        const { service } = build({ detail: detailRow({ status: 'DELIVERED', claimId: 'c1', claimedAt: at(30), sku: { skuCode: 'X', serialNumber: 1, claimedStatus: 'CLAIMED', ownerId: 'buyer-1' } }) });
        expect((await service.get('buyer-1', 'o1')).unit).toMatchObject({ claimed: true, claimedAt: at(30).toISOString() });
    });

    it("someone else's order is a 404", async () => {
        const { service } = build();
        await expect(service.get('buyer-2', 'o1')).rejects.toMatchObject({ statusCode: 404 });
    });
});

describe('POST /orders/:orderId/cancel', () => {
    it('cancels an unpaid order as the buyer and frees the hold', async () => {
        const { service, writes, eventBus } = build();
        await service.cancel('buyer-1', 'o1', { reason: 'Changed my mind' });
        expect(writes.cancelUnpaid).toHaveBeenCalledWith(expect.objectContaining({ orderId: 'o1', source: 'BUYER', actorId: 'buyer-1', reason: 'Changed my mind' }));
        expect(eventBus.publish).toHaveBeenCalledWith('orders.order.status-changed', expect.objectContaining({ to: 'CANCELLED', actorId: 'buyer-1' }));
    });

    it('a paid order points the buyer to a refund', async () => {
        const { service, writes } = build({ owner: { buyerId: 'buyer-1', status: 'PAID', archivedAt: null } });
        await expect(service.cancel('buyer-1', 'o1', {})).rejects.toMatchObject({ code: 'ORDERS_CANCEL_REQUIRES_REFUND' });
        expect(writes.cancelUnpaid).not.toHaveBeenCalled();
    });

    it('cancelling twice is not an error', async () => {
        const { service, writes } = build({ owner: { buyerId: 'buyer-1', status: 'CANCELLED', archivedAt: null } });
        await expect(service.cancel('buyer-1', 'o1', {})).resolves.toBeDefined();
        expect(writes.cancelUnpaid).not.toHaveBeenCalled();
    });

    it('payment landing at the same moment wins (409)', async () => {
        const { service } = build({ cancelled: false });
        await expect(service.cancel('buyer-1', 'o1', {})).rejects.toMatchObject({ statusCode: 409 });
    });

    it("someone else's order is a 404", async () => {
        const { service } = build();
        await expect(service.cancel('buyer-2', 'o1', {})).rejects.toMatchObject({ statusCode: 404 });
    });
});

describe('GET /orders/:orderId: lines and totals', () => {
    it('shows each line with its frozen price, tax and shipping, and the order totals as the sum', async () => {
        const second = {
            id: 'l2', position: 2, quantity: 2, unitPrice: dec('500.00'), subtotal: dec('1000.00'),
            taxRate: dec('18'), taxAmount: dec('152.54'), shippingAmount: dec('60.00'), discountAmount: dec('0.00'),
            lineTotal: dec('1060.00'), refundedAmount: dec('0.00'),
            snapshot: { shipping: { providerName: 'Delhivery', rateId: 'r1' } },
            variant: null, drop: { ...drop, id: 'drop-2', name: 'Poster', groupCode: 'KZ-PO' },
        };
        const base = detailRow();
        const { service } = build({ detail: detailRow({
            amount: dec('3559.00'), subtotalAmount: dec('3499.00'), taxAmount: dec('420.29'), shippingAmount: dec('60.00'),
            lines: [...base.lines, second],
        }) });
        const d = await service.get('buyer-1', 'o1');

        expect(d.lines).toHaveLength(2);
        expect(d.lines[0]).toMatchObject({
            position: 1, quantity: 1, variantLabel: 'M / Black', unitPrice: '2499.00', subtotal: '2499.00',
            taxRate: '12.000', taxAmount: '267.75', shippingAmount: '0.00', lineTotal: '2499.00', shippingProvider: null,
        });
        expect(d.lines[1]).toMatchObject({
            position: 2, quantity: 2, unitPrice: '500.00', subtotal: '1000.00', taxRate: '18.000', taxAmount: '152.54',
            shippingAmount: '60.00', lineTotal: '1060.00', shippingProvider: 'Delhivery',
            product: { name: 'Poster', imageUrl: 'https://cdn.example/drop-images/tee.png' },
        });
        expect(d.totals).toEqual({
            subtotal: '3499.00', taxAmount: '420.29', shippingAmount: '60.00', discountAmount: '0.00',
            totalAmount: '3559.00', refundedAmount: '0.00', currency: 'INR',
        });
        // The total is the lines' totals added up.
        const sum = d.lines.reduce((n, l) => n + Math.round(Number(l.lineTotal) * 100), 0);
        expect(sum).toBe(Math.round(Number(d.totals.totalAmount) * 100));
    });

    it('an order with no line rows has an empty list, not an error', async () => {
        const { service } = build({ detail: detailRow({ lines: [] }) });
        await expect(service.get('buyer-1', 'o1')).resolves.toMatchObject({ lines: [] });
    });
});

describe('GET /orders/:orderId: refunds per line', () => {
    const lineRow = (id: string, position: number, lineTotal: string) => ({
        id, position, quantity: 1, unitPrice: dec(lineTotal), subtotal: dec(lineTotal),
        taxRate: dec('12'), taxAmount: dec('0.00'), shippingAmount: dec('0.00'), discountAmount: dec('0.00'),
        lineTotal: dec(lineTotal), refundedAmount: dec('0.00'), snapshot: null, variant: null, drop,
    });
    const twoLines = [lineRow('l1', 1, '1000.00'), lineRow('l2', 2, '1499.00')];
    const refund = (over: Record<string, unknown>) => ({
        id: 'r1', status: 'AWAITING_RETURN', reasonCode: 'DEFECTIVE_ITEM', reason: 'Torn seam', amount: dec('1000.00'), currency: 'INR',
        orderLineId: 'l1', quantity: null,
        physicalReturnRequired: true, physicalReturnConfirmedAt: null, rejectionReason: null, processedAt: null, gatewayStatus: null,
        createdAt: at(8), _count: { evidence: 0 }, ...over,
    });

    it('a refund open on one line blocks that line only; the order can still take a refund on the other', async () => {
        const { service } = build({ detail: detailRow({ lines: twoLines, refundRequests: [refund({})] }) });
        const d = await service.get('buyer-1', 'o1');

        expect(d.lines.map((l) => [l.id, l.canRequestRefund, l.refundBlockedReason])).toEqual([
            ['l1', false, 'REFUND_IN_PROGRESS'],
            ['l2', true, null],
        ]);
        expect(d.actions).toMatchObject({ canRequestRefund: true, refundBlockedReason: null });
    });

    it('shows how much more each line can be refunded', async () => {
        const { service } = build({ detail: detailRow({
            lines: twoLines,
            refundRequests: [refund({ status: 'PROCESSED', amount: dec('400.00'), processedAt: at(9), gatewayStatus: 'SUCCEEDED' })],
        }) });
        const d = await service.get('buyer-1', 'o1');
        expect(d.lines[0]).toMatchObject({ refundable: '600.00', canRequestRefund: true });
        expect(d.lines[1]).toMatchObject({ refundable: '1499.00' });
    });

    it('a line refunded in full is closed, and with every line closed the order says fully refunded', async () => {
        const { service } = build({ detail: detailRow({
            lines: twoLines,
            refundRequests: [
                refund({ id: 'r1', status: 'PROCESSED', amount: dec('1000.00'), orderLineId: 'l1', processedAt: at(9) }),
                refund({ id: 'r2', status: 'PROCESSED', amount: dec('1499.00'), orderLineId: 'l2', processedAt: at(9) }),
            ],
        }) });
        const d = await service.get('buyer-1', 'o1');
        expect(d.lines.every((l) => !l.canRequestRefund && l.refundBlockedReason === 'FULLY_REFUNDED')).toBe(true);
        expect(d.actions).toMatchObject({ canRequestRefund: false, refundBlockedReason: 'FULLY_REFUNDED' });
    });

    it('each refund says which line it is for, and how many units', async () => {
        const { service } = build({ detail: detailRow({ lines: twoLines, refundRequests: [refund({ orderLineId: 'l2', quantity: 1 })] }) });
        const d = await service.get('buyer-1', 'o1');
        expect(d.refunds[0]).toMatchObject({ orderLineId: 'l2', quantity: 1 });
    });

    it('a refund that predates lines reads as the first line, and shows no line id', async () => {
        const { service } = build({ detail: detailRow({ lines: twoLines, refundRequests: [refund({ orderLineId: null })] }) });
        const d = await service.get('buyer-1', 'o1');
        expect(d.refunds[0]!.orderLineId).toBeNull();
        expect(d.lines[0]).toMatchObject({ canRequestRefund: false, refundBlockedReason: 'REFUND_IN_PROGRESS' });
        expect(d.lines[1]!.canRequestRefund).toBe(true);
    });

    it('a refund the provider failed gives its line back', async () => {
        const { service } = build({ detail: detailRow({
            lines: twoLines,
            refundRequests: [refund({ status: 'PROCESSED', amount: dec('1000.00'), gatewayStatus: 'FAILED', processedAt: at(9) })],
        }) });
        const d = await service.get('buyer-1', 'o1');
        expect(d.lines[0]).toMatchObject({ refundable: '1000.00', canRequestRefund: true });
        expect(d.refunds[0]!.failed).toBe(true);
    });
});
