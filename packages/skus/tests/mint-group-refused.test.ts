import { SkuService } from '../src/service/sku.service';
import { SKUS_ERROR_CODES } from '../src/constants/skus.constant';

/** A box (group drop) has no units of its own. docs/products/group-drops.md. */
describe('minting on a box', () => {
    it('is refused before anything is counted or written', async () => {
        const repo = {
            isGroupWithin: jest.fn(async () => true),
            countForProduct: jest.fn(async () => 0),
            mintWithin: jest.fn(),
        };
        const service = new SkuService({ skus: repo } as never);
        await expect(
            service.mintWithin({} as never, { productId: 'box', groupCode: '123456780000', totalSupply: 0, count: 5 }),
        ).rejects.toMatchObject({ code: SKUS_ERROR_CODES.GROUP_HAS_NO_UNITS });
        expect(repo.countForProduct).not.toHaveBeenCalled();
        expect(repo.mintWithin).not.toHaveBeenCalled();
    });
});
