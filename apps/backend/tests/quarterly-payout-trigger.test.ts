import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { createQuarterlyPayoutTrigger } from '../src/jobs/quarterly-payout-trigger';

const RESULT = { period: { label: 'x' }, scheduled: [1], skipped: [], catchUp: { ordersChecked: 0, entriesAccrued: 0 } };
const logger = { info() {}, error() {} };

function build(at: string, run?: (input: { quarter: string; catchUpFrom: Date }) => Promise<typeof RESULT>) {
    let clock = new Date(at);
    const calls: { quarter: string; catchUpFrom: Date }[] = [];
    const trigger = createQuarterlyPayoutTrigger({
        logger,
        now: () => clock,
        run: run ?? (async (input) => { calls.push(input); return RESULT; }),
    });
    return { trigger, calls, setClock: (v: string) => { clock = new Date(v); } };
}

describe('quarterly payout trigger', () => {
    it('on day 1 of a quarter, pays the quarter that just ended, catching up from the quarter before', async () => {
        const { trigger, calls } = build('2027-01-01T02:00:00Z');
        assert.equal(await trigger.tick(), '2026-Q4');
        assert.equal(calls[0]!.quarter, '2026-Q4');
        assert.equal(calls[0]!.catchUpFrom.toISOString(), '2026-07-01T00:00:00.000Z');
    });

    it('runs once per quarter in a process', async () => {
        const { trigger, calls, setClock } = build('2027-01-01T02:00:00Z');
        await trigger.tick();
        setClock('2027-01-02T02:00:00Z');
        assert.equal(await trigger.tick(), null);
        assert.equal(calls.length, 1);
    });

    it('does nothing after the first week of the quarter', async () => {
        const { trigger, calls } = build('2027-01-08T00:00:00Z');
        assert.equal(await trigger.tick(), null);
        assert.equal(calls.length, 0);
    });

    it('a failed run is retried on the next tick', async () => {
        let fail = true;
        const { trigger } = build('2026-10-03T00:00:00Z', async () => {
            if (fail) throw new Error('db down');
            return RESULT;
        });
        assert.equal(await trigger.tick(), null);
        fail = false;
        assert.equal(await trigger.tick(), '2026-Q3');
    });

    it('does not overlap a run still in progress', async () => {
        let release!: () => void;
        let calls = 0;
        const { trigger } = build('2026-10-01T00:00:00Z', () => {
            calls += 1;
            return new Promise((resolve) => { release = () => resolve(RESULT); });
        });
        const first = trigger.tick();
        assert.equal(await trigger.tick(), null);
        release();
        assert.equal(await first, '2026-Q3');
        assert.equal(calls, 1);
    });
});
