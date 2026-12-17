import { DropContentService } from '../src/service/drop-content.service';

/** GET /artist/drops/:id/content: `drop.kind` says whether the drop is a box. docs/products/group-drops.md. */
describe('drop content overview', () => {
    const build = (kind?: 'SINGLE' | 'GROUP') => new DropContentService({
        drops: {
            findDrop: jest.fn(async () => ({
                id: 'd1', publicCode: null, name: 'Drop', totalSupply: 10, released: true, archived: false,
                ...(kind ? { kind, isGroup: kind === 'GROUP' } : {}),
            })),
            listForDrop: jest.fn(async () => []),
            countExclusive: jest.fn(async () => 0),
            openedCounts: jest.fn(async () => new Map()),
        },
    } as never);

    it('carries the drop kind', async () => {
        expect((await build('GROUP').overview('d1')).drop).toMatchObject({ id: 'd1', kind: 'GROUP' });
        expect((await build('SINGLE').overview('d1')).drop.kind).toBe('SINGLE');
    });

    it('reads a drop with no kind as SINGLE', async () => {
        expect((await build().overview('d1')).drop.kind).toBe('SINGLE');
    });
});
