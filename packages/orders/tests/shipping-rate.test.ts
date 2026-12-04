import { Prisma } from '@hitbox/database';
import { resolveShippingRate, shippingForLine, shippingSnapshotOf } from '../src/domain/shipping-rate';
import type { ShippingRateRow } from '../src/domain/shipping-rate';

/** Which shipping rate a line gets, and what it costs. Pure functions, no database. */

const dec = (v: string) => new Prisma.Decimal(v);
const rate = (over: Partial<ShippingRateRow> & { id: string }): ShippingRateRow => ({
    marketId: 'm1', warehouseId: null, providerName: 'Delhivery', productId: null, category: null,
    amount: dec('50.00'), perUnit: false, priority: 0, ...over,
});
const target = { productId: 'p1', category: 'POSTER', warehouseId: 'w1' };

describe('resolveShippingRate: the most specific rate wins', () => {
    it('a rate for the drop beats one for its category, which beats the market-wide rate', () => {
        const rates = [
            rate({ id: 'general' }),
            rate({ id: 'category', category: 'poster' }),
            rate({ id: 'drop', productId: 'p1' }),
        ];
        expect(resolveShippingRate(rates, target)?.id).toBe('drop');
        expect(resolveShippingRate(rates.filter((r) => r.id !== 'drop'), target)?.id).toBe('category');
        expect(resolveShippingRate([rates[0]!], target)?.id).toBe('general');
    });

    it('a category rate matches any letter case and stray spaces', () => {
        expect(resolveShippingRate([rate({ id: 'c', category: '  Poster ' })], target)?.id).toBe('c');
    });

    it('a rate for another drop or another category does not apply', () => {
        const rates = [rate({ id: 'other-drop', productId: 'p2' }), rate({ id: 'other-cat', category: 'FIGURE' })];
        expect(resolveShippingRate(rates, target)).toBeNull();
    });

    it('a category rate does not apply to a drop with no category', () => {
        expect(resolveShippingRate([rate({ id: 'c', category: 'POSTER' })], { ...target, category: null })).toBeNull();
    });
});

describe('resolveShippingRate: warehouse and priority', () => {
    it('a rate tied to this warehouse beats one for any warehouse, at equal specificity', () => {
        const rates = [rate({ id: 'any' }), rate({ id: 'this', warehouseId: 'w1' })];
        expect(resolveShippingRate(rates, target)?.id).toBe('this');
    });

    it('a rate tied to a different warehouse never applies', () => {
        expect(resolveShippingRate([rate({ id: 'elsewhere', warehouseId: 'w2' })], target)).toBeNull();
    });

    it('specificity outranks warehouse: a drop rate for any warehouse beats a general rate for this one', () => {
        const rates = [rate({ id: 'general-here', warehouseId: 'w1' }), rate({ id: 'drop-any', productId: 'p1' })];
        expect(resolveShippingRate(rates, target)?.id).toBe('drop-any');
    });

    it('a line with no warehouse only gets rates that are not tied to one', () => {
        const rates = [rate({ id: 'tied', warehouseId: 'w1' }), rate({ id: 'free-for-all' })];
        expect(resolveShippingRate(rates, { ...target, warehouseId: null })?.id).toBe('free-for-all');
    });

    it('higher priority breaks a tie', () => {
        const rates = [rate({ id: 'low', priority: 1 }), rate({ id: 'high', priority: 5 })];
        expect(resolveShippingRate(rates, target)?.id).toBe('high');
    });

    it('is deterministic when everything ties: the lower id', () => {
        const rates = [rate({ id: 'b' }), rate({ id: 'a' })];
        expect(resolveShippingRate(rates, target)?.id).toBe('a');
        expect(resolveShippingRate([...rates].reverse(), target)?.id).toBe('a');
    });

    it('no rates at all means no rate (free shipping)', () => {
        expect(resolveShippingRate([], target)).toBeNull();
    });
});

describe('shippingForLine', () => {
    it('a flat rate is charged once per line, however many units', () => {
        expect(shippingForLine(rate({ id: 'r', amount: dec('50.00'), perUnit: false }), 3).toFixed(2)).toBe('50.00');
    });

    it('a per-unit rate is charged for every unit', () => {
        expect(shippingForLine(rate({ id: 'r', amount: dec('12.50'), perUnit: true }), 3).toFixed(2)).toBe('37.50');
    });

    it('no rate is free', () => {
        expect(shippingForLine(null, 5).toFixed(2)).toBe('0.00');
    });

    it('a zero-amount rate is free, and still counts as the chosen rate', () => {
        const free = rate({ id: 'free', productId: 'p1', amount: dec('0.00') });
        const chosen = resolveShippingRate([rate({ id: 'general' }), free], target);
        expect(chosen?.id).toBe('free');
        expect(shippingForLine(chosen, 2).toFixed(2)).toBe('0.00');
    });
});

describe('shippingSnapshotOf', () => {
    it('freezes what was applied, so a later rate edit cannot change the order', () => {
        const snapshot = shippingSnapshotOf(rate({ id: 'r1', amount: dec('12.5'), perUnit: true, providerName: 'Blue Dart' }), 'w1');
        expect(snapshot).toEqual({
            rateId: 'r1', providerName: 'Blue Dart', warehouseId: 'w1', perUnit: true, unitAmount: '12.50',
        });
    });
});
