import { randomUUID } from 'node:crypto';
import { Prisma } from '@hitbox/database';
import type { CartItem, PrismaClient } from '@hitbox/database';

/** Cart rows. Removal on payment happens inside `OrderWriteRepository.markPaid`. */
export class CartRepository {
    constructor(private readonly prisma: PrismaClient) { }

    list(userId: string): Promise<CartItem[]> {
        return this.prisma.cartItem.findMany({
            where: { userId },
            orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        });
    }

    count(userId: string): Promise<number> {
        return this.prisma.cartItem.count({ where: { userId } });
    }

    /** `findFirst`: the compound unique cannot be addressed with a null variant. */
    findOne(userId: string, productId: string, variantId: string | null, partsKey = ''): Promise<CartItem | null> {
        return this.prisma.cartItem.findFirst({ where: { userId, productId, variantId, partsKey } });
    }

    create(input: {
        userId: string;
        productId: string;
        variantId: string | null;
        quantity: number;
        /** Box only: the variant picked per part, and its canonical key. */
        parts?: { productId: string; variantId: string }[] | null;
        partsKey?: string;
    }): Promise<CartItem> {
        const now = new Date();
        const { parts, ...rest } = input;
        return this.prisma.cartItem.create({
            data: {
                id: randomUUID(),
                ...rest,
                ...(parts && parts.length > 0 ? { parts: parts as unknown as Prisma.InputJsonValue } : {}),
                createdAt: now,
                updatedAt: now,
            },
        });
    }

    /**
     * A box's parts with each part's active variants, or null when the drop is
     * not a box. For checking the sizes a buyer picks before they go in the cart.
     */
    async findBoxParts(productId: string): Promise<
        { id: string; name: string; variants: { id: string; label: string }[] }[] | null
    > {
        const drop = await this.prisma.drop.findUnique({
            where: { id: productId },
            select: {
                kind: true,
                groupItems: {
                    orderBy: { position: 'asc' },
                    select: {
                        child: {
                            select: {
                                id: true,
                                name: true,
                                dropVariants: {
                                    where: { archivedAt: null, isActive: true },
                                    orderBy: { position: 'asc' },
                                    select: { id: true, label: true },
                                },
                            },
                        },
                    },
                },
            },
        });
        if (!drop || drop.kind !== 'GROUP') return null;
        return drop.groupItems.map((item) => ({
            id: item.child.id,
            name: item.child.name,
            variants: item.child.dropVariants,
        }));
    }

    /** Sets the units wanted on one of the caller's rows. Null when it is not theirs. */
    async setQuantity(userId: string, id: string, quantity: number): Promise<CartItem | null> {
        const result = await this.prisma.cartItem.updateMany({
            where: { id, userId },
            data: { quantity, updatedAt: new Date() },
        });
        if (result.count === 0) return null;
        return this.prisma.cartItem.findFirst({ where: { id, userId } });
    }

    async deleteById(userId: string, id: string): Promise<number> {
        return (await this.prisma.cartItem.deleteMany({ where: { id, userId } })).count;
    }

    async clear(userId: string): Promise<number> {
        return (await this.prisma.cartItem.deleteMany({ where: { userId } })).count;
    }
}
