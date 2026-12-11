import { describe, expect, it, jest } from '@jest/globals';
import { Prisma } from '@hitbox/database';
import { NOOP_FINANCE_AUDIT } from '../src/domain/interfaces/audit-recorder.port';
import { FinanceScope } from '../src/domain/finance-access';
import type { FinanceAccess } from '../src/domain/finance-access';
import { FinanceLedgerService } from '../src/service/finance-ledger.service';

/**
 * An artist's own royalty entries must not tell them which items are claimed
 * (no unit, no claim), and must not show the money side of a return (no
 * adjustment trail, a returned sale shows as RETURNED).
 */
const ENTRY = {
    id: 'entry-1', orderId: 'order-1', ruleId: 'rule-1', skuId: 'sku-1', claimId: 'claim-1',
    orderLineUnitId: 'unit-1', accrualKey: 'k', payeeType: 'ARTIST', payeeArtistId: 'artist-123',
    payeeOrganizationId: null, basis: 'NET_PROFIT', percentage: new Prisma.Decimal(15),
    grossRevenue: new Prisma.Decimal(100), costOfGoods: new Prisma.Decimal(25), netProfit: new Prisma.Decimal(75),
    amount: new Prisma.Decimal('11.25'), currency: 'USD', entryType: 'ORIGINAL', status: 'REVERSED',
    adjustsEntryId: null, payoutId: null, accruedAt: new Date('2026-06-01'), saleAt: new Date('2026-06-01'),
    eligibleAt: new Date('2026-07-01'), paidAt: null, createdAt: new Date('2026-06-01'),
    payeeArtist: { id: 'artist-123', name: 'Artist' }, payeeOrganization: null,
};

function build() {
    const ledger = {
        list: jest.fn(async () => ({ total: 1, items: [ENTRY] })),
        artistIdForUser: jest.fn(async () => 'artist-123'),
    };
    const financeLedger = { adjustmentsFor: jest.fn(async () => [{ id: 'adj-1' }]) };
    const service = new FinanceLedgerService({
        financeLedger: financeLedger as never,
        ledger: ledger as never,
        eventBus: { publish: jest.fn(), subscribe: jest.fn() } as never,
        audit: NOOP_FINANCE_AUDIT,
        logger: { info: () => undefined, warn: () => undefined, error: () => undefined } as never,
    });
    return { service, ledger, financeLedger };
}

const ARTIST: FinanceAccess = { userId: 'u', scope: FinanceScope.OWN, organizationIds: [], canManage: false, canOverride: false };
const STAFF: FinanceAccess = { userId: 's', scope: FinanceScope.GLOBAL, organizationIds: null, canManage: true, canOverride: true };

describe('royalty entries: artist view', () => {
    it('has no unit or claim, shows a returned sale as RETURNED, and says when it is payable', async () => {
        const { service, ledger } = build();
        const { items } = await service.listRoyaltyEntries({ page: 1, limit: 20 } as never, ARTIST);
        expect(items[0]).not.toHaveProperty('skuId');
        expect(items[0]).not.toHaveProperty('claimId');
        expect(items[0]).toMatchObject({ status: 'RETURNED', payableFrom: '2026-07-01T00:00:00.000Z' });
        // Scope: own payee, original sale entries only.
        expect(ledger.list).toHaveBeenCalledWith(expect.objectContaining({
            scopeFilter: { payeeArtistId: 'artist-123', entryType: 'ORIGINAL' },
        }));
    });

    it('gives an artist no adjustment trail on an entry', async () => {
        const { service, financeLedger } = build();
        const entry = await service.getRoyaltyEntry('entry-1', ARTIST);
        expect(entry.adjustments).toEqual([]);
        expect(financeLedger.adjustmentsFor).not.toHaveBeenCalled();
    });

    it('leaves the staff view as it was', async () => {
        const { service } = build();
        const { items } = await service.listRoyaltyEntries({ page: 1, limit: 20 } as never, STAFF);
        expect(items[0]).toMatchObject({ skuId: 'sku-1', claimId: 'claim-1', status: 'REVERSED' });
    });
});
