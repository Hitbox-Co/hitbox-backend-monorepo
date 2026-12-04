import type { Prisma, PrismaClient } from '@hitbox/database';
import { AppError } from '@hitbox/shared';
import { ORDERS_ERROR_CODES, UNIT_ASSIGNABLE_STATUSES } from '../constants/orders.constant';
import type { FulfilmentQueueQuery } from '../dto/order-fulfilment.dto';
import { recordStatusChange } from './order-history';
import { lockSku } from './sku-lock';

/**
 * Scan-to-assign: matching a placed order to the physical unit that goes into
 * its parcel. docs/orders/order-unit-assignment-api.md.
 *
 * At checkout, `placeOrder` holds the lowest free serial of the variant — a
 * PLACEHOLDER that guarantees stock, not a promise of that physical item.
 * Packers can't find tag #123 among 500 identical shirts, so at packing they
 * take any matching shirt and scan it; this repository moves the order's hold
 * from the placeholder to the scanned unit and confirms it, in one
 * transaction. The placeholder goes straight back into stock.
 *
 * An order can hold several lines and several units. Packing is per UNIT
 * (`OrderLineUnit`): each is matched to a scanned item on its own, and the
 * order is `unitAssignedAt` (and PROCESSING, ready to ship) only when every one
 * of its live units is.
 *
 * Reaches `Sku` directly, the same documented shortcut `placeOrder` already
 * takes: availability is defined in terms of orders and reservations, which
 * this module owns.
 */

const fulfilmentSelect = {
    id: true,
    publicCode: true,
    status: true,
    organizationId: true,
    productId: true,
    variantId: true,
    skuId: true,
    unitAssignedAt: true,
    unitAssignedById: true,
    placedAt: true,
    drop: { select: { groupCode: true, name: true } },
    variant: { select: { label: true, variantCode: true } },
    sku: { select: { id: true, skuCode: true, serialNumber: true, tagId: true, variantId: true } },
    // Every live hold. A unit whose hold is not here was released (refunded and returned).
    inventoryReservations: {
        where: { status: 'COMMITTED' },
        orderBy: { createdAt: 'asc' },
        select: {
            id: true,
            skuId: true,
            sku: { select: { id: true, skuCode: true, serialNumber: true, tagId: true, variantId: true } },
        },
    },
    lines: {
        orderBy: { position: 'asc' },
        select: {
            id: true,
            position: true,
            productId: true,
            variantId: true,
            quantity: true,
            drop: { select: { groupCode: true, name: true } },
            variant: { select: { label: true, variantCode: true } },
            units: {
                orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
                select: {
                    id: true,
                    skuId: true,
                    reservationId: true,
                    unitAssignedAt: true,
                    unitAssignedById: true,
                    sku: { select: { id: true, skuCode: true, serialNumber: true, tagId: true, variantId: true } },
                },
            },
        },
    },
} satisfies Prisma.OrderSelect;

export type FulfilmentOrderRow = Prisma.OrderGetPayload<{ select: typeof fulfilmentSelect }>;

const unitSelect = {
    id: true,
    skuCode: true,
    serialNumber: true,
    tagId: true,
    productId: true,
    variantId: true,
    isActive: true,
    archivedAt: true,
    claimedStatus: true,
    resaleBlocked: true,
    tagLifecycleState: true,
} satisfies Prisma.SkuSelect;

export type ScannedUnitRow = Prisma.SkuGetPayload<{ select: typeof unitSelect }>;

/** A live hold — the same definition `placeOrder` uses. */
const liveHold = (now: Date): Prisma.InventoryReservationWhereInput => ({
    OR: [{ status: 'COMMITTED' }, { status: 'HELD', expiresAt: { gt: now } }],
});

/**
 * A unit a packer may put in a parcel, by every rule a scan checks
 * (`unshippableReason` plus "free"): live, unclaimed, not blocked, tag bound
 * and BOUND, and on no order and no live hold. Used to list what to pick, so
 * the list can never offer a unit the scan will then refuse.
 */
const packableWhere: Prisma.SkuWhereInput = {
    isActive: true,
    archivedAt: null,
    claimedStatus: 'UNCLAIMED',
    resaleBlocked: false,
    tagId: { not: null },
    tagLifecycleState: 'BOUND',
};

const freeWhere = (now: Date): Prisma.SkuWhereInput => ({
    orders: { none: {} },
    inventoryReservations: { none: liveHold(now) },
});

/** Orders waiting for a packer: paid, holding stock, with a unit still to confirm. */
const waitingWhere = (organizationIds: string[] | null): Prisma.OrderWhereInput => ({
    status: { in: [...UNIT_ASSIGNABLE_STATUSES] },
    unitAssignedAt: null,
    archivedAt: null,
    inventoryReservations: { some: { status: 'COMMITTED' } },
    ...(organizationIds === null ? {} : { organizationId: { in: organizationIds } }),
});

export class OrderFulfilmentRepository {
    constructor(private readonly prisma: PrismaClient) { }

    findOrder(orderId: string): Promise<FulfilmentOrderRow | null> {
        return this.prisma.order.findUnique({ where: { id: orderId }, select: fulfilmentSelect });
    }

    findUnit(scan: { tagId?: string; skuCode?: string; serialNumber?: number; productId?: string }) {
        if (scan.tagId) return this.prisma.sku.findUnique({ where: { tagId: scan.tagId }, select: unitSelect });
        if (scan.skuCode) return this.prisma.sku.findUnique({ where: { skuCode: scan.skuCode }, select: unitSelect });
        if (scan.serialNumber !== undefined && scan.productId) {
            return this.prisma.sku.findUnique({
                where: { productId_serialNumber: { productId: scan.productId, serialNumber: scan.serialNumber } },
                select: unitSelect,
            });
        }
        return Promise.resolve(null);
    }

    /**
     * Who already has this unit, if anyone: the order it was sold on, or the
     * order whose live hold is on it. Read outside the swap transaction to
     * explain a refusal; the transaction re-checks and stays the authority.
     */
    async unitHolder(
        skuId: string,
        now: Date,
    ): Promise<{ reason: 'SOLD' | 'HELD'; orderId: string | null; orderPublicCode: string | null; orderStatus: string | null } | null> {
        // A unit of a multi-unit order is on the order only through its unit row.
        const soldUnit = await this.prisma.orderLineUnit.findFirst({
            where: {
                skuId,
                orderLine: { order: { status: { in: ['PAID', 'PROCESSING', 'SHIPPED', 'DELIVERED'] } } },
            },
            orderBy: { createdAt: 'desc' },
            select: { reservationId: true, orderLine: { select: { order: { select: { id: true, publicCode: true, status: true } } } } },
        });
        if (soldUnit) {
            const hold = soldUnit.reservationId
                ? await this.prisma.inventoryReservation.findFirst({
                    where: { id: soldUnit.reservationId, status: 'COMMITTED' },
                    select: { id: true },
                })
                : null;
            // A released unit row (refunded, returned to stock) is history, not a sale.
            if (hold) {
                const order = soldUnit.orderLine.order;
                return { reason: 'SOLD', orderId: order.id, orderPublicCode: order.publicCode, orderStatus: order.status };
            }
        }
        const sold = await this.prisma.order.findFirst({
            where: { skuId },
            orderBy: { placedAt: 'desc' },
            select: { id: true, publicCode: true, status: true },
        });
        if (sold) {
            return { reason: 'SOLD', orderId: sold.id, orderPublicCode: sold.publicCode, orderStatus: sold.status };
        }
        const hold = await this.prisma.inventoryReservation.findFirst({
            where: { skuId, ...liveHold(now) },
            select: { order: { select: { id: true, publicCode: true, status: true } } },
        });
        if (!hold) return null;
        return {
            reason: 'HELD',
            orderId: hold.order.id,
            orderPublicCode: hold.order.publicCode,
            orderStatus: hold.order.status,
        };
    }

    /**
     * Units that would pass a scan for this order: the right drop (and
     * variant, when the order has one), packable, and free — or the unit
     * already held for this order (its placeholder, or its confirmed unit).
     */
    async candidates(input: {
        productId: string;
        variantId: string | null;
        heldSkuId: string;
        search?: string | undefined;
        skip: number;
        take: number;
        now: Date;
    }): Promise<{ total: number; items: { id: string; skuCode: string; serialNumber: number; tagId: string | null; variantId: string | null; chipVerifiable: boolean }[] }> {
        const serial = input.search && /^\d+$/.test(input.search) ? Number(input.search) : undefined;
        const where: Prisma.SkuWhereInput = {
            productId: input.productId,
            ...(input.variantId !== null ? { variantId: input.variantId } : {}),
            ...packableWhere,
            AND: [
                { OR: [{ id: input.heldSkuId }, freeWhere(input.now)] },
                ...(input.search
                    ? [{
                        OR: [
                            { skuCode: { contains: input.search, mode: 'insensitive' as const } },
                            ...(serial !== undefined ? [{ serialNumber: serial }] : []),
                        ],
                    }]
                    : []),
            ],
        };
        const [total, items] = await Promise.all([
            this.prisma.sku.count({ where }),
            this.prisma.sku.findMany({
                where,
                select: {
                    id: true,
                    skuCode: true,
                    serialNumber: true,
                    tagId: true,
                    variantId: true,
                    // Only whether a tap on the chip can be verified (BOUND / ACTIVE
                    // with an ACTIVE key), never the key.
                    currentNfcTag: {
                        select: {
                            lifecycleState: true,
                            keys: { where: { status: 'ACTIVE' }, select: { id: true }, take: 1 },
                        },
                    },
                },
                orderBy: { serialNumber: 'asc' },
                skip: input.skip,
                take: input.take,
            }),
        ]);
        return {
            total,
            items: items.map(({ currentNfcTag, ...sku }) => ({
                ...sku,
                chipVerifiable:
                    currentNfcTag !== null &&
                    (currentNfcTag.lifecycleState === 'BOUND' || currentNfcTag.lifecycleState === 'ACTIVE') &&
                    currentNfcTag.keys.length > 0,
            })),
        };
    }

    async queue(
        query: FulfilmentQueueQuery,
        organizationIds: string[] | null,
    ): Promise<{ total: number; items: FulfilmentOrderRow[] }> {
        const where: Prisma.OrderWhereInput = {
            ...waitingWhere(organizationIds),
            // An order is wanted for a drop or variant when any of its lines is.
            ...(query.productId || query.variantId
                ? {
                    lines: {
                        some: {
                            ...(query.productId ? { productId: query.productId } : {}),
                            ...(query.variantId ? { variantId: query.variantId } : {}),
                        },
                    },
                }
                : {}),
        };
        const [total, items] = await Promise.all([
            this.prisma.order.count({ where }),
            this.prisma.order.findMany({
                where,
                select: fulfilmentSelect,
                // First come, first packed.
                orderBy: { placedAt: 'asc' },
                skip: (query.page - 1) * query.limit,
                take: query.limit,
            }),
        ]);
        return { total, items };
    }

    /** The oldest order waiting for a unit of this drop/variant — for scan-first packing. */
    findOldestWaiting(input: {
        productId: string;
        variantId: string | null;
        organizationIds: string[] | null;
    }): Promise<{ id: string } | null> {
        return this.prisma.order.findFirst({
            where: {
                ...waitingWhere(input.organizationIds),
                lines: {
                    some: {
                        productId: input.productId,
                        variantId: input.variantId,
                        units: { some: { unitAssignedAt: null } },
                    },
                },
            },
            select: { id: true },
            orderBy: { placedAt: 'asc' },
        });
    }

    /**
     * Moves one unit's hold onto `toSkuId` and confirms it, in one transaction.
     *
     *  1. `toSkuId` must be free by the same rule checkout uses: on no order,
     *     held by no live reservation. Checked inside the transaction, under the lock.
     *  2. The unit's reservation is moved from the placeholder to the scanned
     *     item (guarded on its current sku, so a concurrent swap fails), and the
     *     unit row follows it.
     *  3. The unit is stamped as assigned. When it was the order's first unit,
     *     `Order.skuId` (the single-item mirror) follows.
     *  4. When no live unit of the order is left to scan, the order gets its own
     *     `unitAssignedAt` and moves PAID -> PROCESSING (guarded on the status we
     *     read). Until then it stays PAID and cannot be shipped.
     *  5. Verify exactly one live hold is on the scanned item. Two packers who
     *     scanned the same shirt both pass step 1; one fails under the lock.
     *
     * The placeholder needs no write: with no reservation on it, it is available
     * again by definition.
     */
    async assign(input: {
        orderId: string;
        unitId: string;
        reservationId: string;
        fromSkuId: string;
        toSkuId: string;
        expectedStatus: string;
        actorId: string;
        now: Date;
    }): Promise<{ statusChanged: boolean; allAssigned: boolean }> {
        const conflict = () =>
            AppError.conflict(
                'This order or this unit changed while you were scanning (another packer?). Reload and scan again.',
                ORDERS_ERROR_CODES.ASSIGN_CONFLICT,
            );

        return this.prisma.$transaction(
            async (tx) => {
                if (input.toSkuId !== input.fromSkuId) {
                    // Same lock as checkout and settlement (sku-lock.ts).
                    await lockSku(tx, input.toSkuId);
                    const free = await tx.sku.findFirst({
                        where: {
                            id: input.toSkuId,
                            orders: { none: {} },
                            inventoryReservations: { none: liveHold(input.now) },
                        },
                        select: { id: true },
                    });
                    if (!free) {
                        throw AppError.conflict(
                            'That unit is already sold or held for another order. Scan a different one.',
                            ORDERS_ERROR_CODES.UNIT_UNAVAILABLE,
                        );
                    }

                    const moved = await tx.inventoryReservation.updateMany({
                        where: { id: input.reservationId, skuId: input.fromSkuId, status: 'COMMITTED' },
                        data: { skuId: input.toSkuId },
                    });
                    if (moved.count === 0) throw conflict();

                    const followed = await tx.orderLineUnit.updateMany({
                        where: { id: input.unitId, skuId: input.fromSkuId },
                        data: { skuId: input.toSkuId },
                    });
                    if (followed.count === 0) throw conflict();
                    // The single-item mirror on the order follows its first unit.
                    await tx.order.updateMany({
                        where: { id: input.orderId, skuId: input.fromSkuId },
                        data: { skuId: input.toSkuId, updatedAt: input.now },
                    });
                }

                const stamped = await tx.orderLineUnit.updateMany({
                    where: { id: input.unitId, skuId: input.toSkuId },
                    data: { unitAssignedAt: input.now, unitAssignedById: input.actorId },
                });
                if (stamped.count === 0) throw conflict();

                // Is anything left to scan? Only units whose hold is live count: a unit
                // refunded and returned to stock is no longer part of the parcel.
                const live = await tx.inventoryReservation.findMany({
                    where: { orderId: input.orderId, status: 'COMMITTED' },
                    select: { id: true },
                });
                const open = await tx.orderLineUnit.count({
                    where: {
                        orderLine: { orderId: input.orderId },
                        reservationId: { in: live.map((r) => r.id) },
                        unitAssignedAt: null,
                    },
                });
                const allAssigned = open === 0;

                const statusChanged = allAssigned && input.expectedStatus === 'PAID';
                if (allAssigned) {
                    const updated = await tx.order.updateMany({
                        where: { id: input.orderId, status: input.expectedStatus as never },
                        data: {
                            unitAssignedAt: input.now,
                            unitAssignedById: input.actorId,
                            ...(statusChanged ? { status: 'PROCESSING' } : {}),
                            updatedAt: input.now,
                        },
                    });
                    if (updated.count === 0) throw conflict();
                    if (statusChanged) {
                        await recordStatusChange(tx, {
                            orderId: input.orderId, from: 'PAID', to: 'PROCESSING', source: 'PACKING',
                            actorId: input.actorId, reason: 'Every unit scanned and assigned at packing',
                            metadata: { skuId: input.toSkuId, unitId: input.unitId }, at: input.now,
                        });
                    }
                } else {
                    // Not complete yet, but the order must still be in the state we read.
                    const still = await tx.order.count({ where: { id: input.orderId, status: input.expectedStatus as never } });
                    if (still !== 1) throw conflict();
                }

                const holds = await tx.inventoryReservation.count({
                    where: { skuId: input.toSkuId, ...liveHold(input.now) },
                });
                if (holds !== 1) throw conflict();

                return { statusChanged, allAssigned };
            },
            // Same figures as placeOrder / minting: remote round trips add up.
            { maxWait: 10_000, timeout: 20_000 },
        );
    }
}
