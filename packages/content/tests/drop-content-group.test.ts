import { DropContentService } from '../src/service/drop-content.service';
import { DROP_CONTENT_ERROR_CODES } from '../src/constants/content.constant';

/** A box (group drop) has no content of its own: it goes on its parts. docs/products/group-drops.md. */
describe('drop content on a box', () => {
    it('is refused', async () => {
        const drops = {
            findDrop: jest.fn(async () => ({
                id: 'box', publicCode: null, name: 'Box', totalSupply: 10, released: false, archived: false, isGroup: true,
            })),
            create: jest.fn(),
        };
        const service = new DropContentService({ drops } as never);
        await expect(service.create({ dropId: 'box', tier: 'REGULAR', name: 'Behind the scenes' }))
            .rejects.toMatchObject({ code: DROP_CONTENT_ERROR_CODES.GROUP_HAS_NO_CONTENT });
        expect(drops.create).not.toHaveBeenCalled();
    });
});
