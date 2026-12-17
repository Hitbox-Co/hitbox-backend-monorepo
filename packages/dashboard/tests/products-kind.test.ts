import { DashboardRepository } from '../src/repository/dashboard.repository';

/** GET /admin/dashboard/products rows say whether a drop is a box. docs/products/group-drops.md. */
describe('dashboard product list', () => {
    it('selects kind, so each row carries SINGLE or GROUP', async () => {
        const findMany = jest.fn(async () => [{ id: 'box', kind: 'GROUP' }, { id: 'tee', kind: 'SINGLE' }]);
        const prisma = { drop: { count: jest.fn(async () => 2), findMany } };
        const repository = new DashboardRepository(prisma as any);

        const { items } = await repository.listProducts({ orgIds: null, skip: 0, take: 20 });

        expect((findMany.mock.calls[0] as any[])[0].select).toMatchObject({ kind: true });
        expect(items.map((row: any) => row.kind)).toEqual(['GROUP', 'SINGLE']);
    });
});
