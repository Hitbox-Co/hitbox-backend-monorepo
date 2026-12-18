import { DashboardRepository } from '../src/repository/dashboard.repository';

/** Dashboard fees come from GATEWAY_FEE entries only. docs/finance/payments-and-webhooks.md. */
describe('financeLedgerTotals', () => {
    it('sums fees from GATEWAY_FEE lines, not the sale line’s gatewayFee column', async () => {
        const queryRaw = jest.fn(async (..._args: unknown[]) => []);
        const repository = new DashboardRepository({ $queryRaw: queryRaw } as any);
        await repository.financeLedgerTotals({ from: new Date('2026-12-01'), to: new Date('2027-01-01') } as any, null);

        const sql = (queryRaw.mock.calls[0]![0] as { strings: string[] }).strings.join('?');
        expect(sql).toContain(`f.category = 'GATEWAY_FEE'`);
        expect(sql).not.toContain(`f."gatewayFee"  ELSE`);
    });

    it('sums cost from COST_OF_GOODS lines, not the sale line’s costOfGoods column', async () => {
        const queryRaw = jest.fn(async (..._args: unknown[]) => []);
        const repository = new DashboardRepository({ $queryRaw: queryRaw } as any);
        await repository.financeLedgerTotals({ from: new Date('2026-12-01'), to: new Date('2027-01-01') } as any, null);

        const sql = (queryRaw.mock.calls[0]![0] as { strings: string[] }).strings.join('?');
        expect(sql).toContain(`f.category = 'COST_OF_GOODS'`);
        expect(sql).not.toContain(`f."costOfGoods" ELSE`);
    });
});
