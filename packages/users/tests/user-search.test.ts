import { describe, expect, it, jest } from '@jest/globals';
import { UserSearchAdapter } from '../src/domain/user-search.adapter';
import { BUYERS_ONLY, UserRepository } from '../src/repository/user.repository';

/**
 * The people search must return other buyers only: never a HitBox admin or any
 * other role-holding or artist account. The query runs against a real database
 * separately; here the where-clause the repository builds is asserted.
 */

function fakePrisma(rows: unknown[] = [], total = rows.length) {
    const findMany = jest.fn(async () => rows);
    const count = jest.fn(async () => total);
    const prisma = {
        user: { findMany, count },
        $transaction: jest.fn(async (ops: Promise<unknown>[]) => Promise.all(ops)),
    };
    return { prisma, findMany, count };
}

const searchWhere = async (over: Record<string, unknown> = {}) => {
    const { prisma, findMany } = fakePrisma();
    await new UserRepository(prisma as never).searchByText({ text: 'mia', skip: 0, take: 5, ...over });
    return (findMany.mock.calls[0] as unknown as [{ where: Record<string, unknown> }])[0].where;
};

describe('BUYERS_ONLY', () => {
    it('excludes anyone with a live role assignment other than the buyer role', () => {
        expect(BUYERS_ONLY.roleAssignment_user).toEqual({
            none: { revokedAt: null, role: { name: { not: 'BUYER_COLLECTOR' } } },
        });
    });

    it('excludes anyone with an artist profile', () => {
        expect(BUYERS_ONLY.artists).toEqual({ is: null });
    });
});

describe('UserRepository.searchByText', () => {
    it('applies the buyers-only filter to both the page and the total', async () => {
        const { prisma, findMany, count } = fakePrisma();
        await new UserRepository(prisma as never).searchByText({ text: 'mia', skip: 0, take: 5 });

        for (const call of [findMany.mock.calls[0], count.mock.calls[0]]) {
            const where = (call as unknown as [{ where: Record<string, unknown> }])[0].where;
            expect(where).toMatchObject(BUYERS_ONLY);
            expect(where).toMatchObject({ isActive: true, archivedAt: null });
        }
    });

    it('still matches handle or full name, and leaves out the searcher', async () => {
        const where = await searchWhere({ excludeUserId: 'me' });
        expect(where.id).toEqual({ not: 'me' });
        expect(where.OR).toEqual([
            { handle: { contains: 'mia', mode: 'insensitive' } },
            { fullName: { contains: 'mia', mode: 'insensitive' } },
        ]);
    });

    it('a staff text search cannot widen past buyers: the buyer filter is not inside the OR', async () => {
        const where = await searchWhere();
        expect(where.OR).toHaveLength(2);
        expect(where.roleAssignment_user).toBeDefined();
        expect(where.artists).toBeDefined();
    });
});

describe('UserSearchAdapter', () => {
    it('maps rows to the public search shape and nothing more', async () => {
        const { prisma } = fakePrisma(
            [{
                id: 'u1', handle: 'mia.figures', fullName: 'Mia Lopez', avatarUrl: 'https://img/x.png',
                profileVisibility: 'PRIVATE', email: 'mia@example.com', clerkId: 'clerk_1',
            }],
            1,
        );
        const adapter = new UserSearchAdapter(new UserRepository(prisma as never));
        const result = await adapter.findUsers({ text: 'mia', skip: 0, take: 5 });

        expect(result).toEqual({
            total: 1,
            items: [{ id: 'u1', handle: 'mia.figures', fullName: 'Mia Lopez', avatarUrl: 'https://img/x.png', isPrivate: true }],
        });
    });
});
