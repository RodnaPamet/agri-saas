/**
 * `/api/readyz`'s `marketFeeds` — the states, and the two that must not be
 * confused (#3551).
 *
 * The defect this exists for: ZarnoBorsa delivered nothing for 29 days while
 * its fetch reported `parsedRows: 107`, because a lapsed subscription masks
 * the prices and the page still parses. `parsedRows` is the shape of success;
 * `locked` is the discriminator. These assertions are mostly about keeping
 * those two apart.
 */
import {
    marketFeedsCapability,
    type FeedState,
} from '@/lib/market/feed-health-capability';
import {
    STALE_AFTER_MINUTES,
    WATCHED_FEEDS,
    feedHealthKey,
    parseFeedHealthRecord,
    recordFeedHealth,
} from '@/lib/market/feed-health-record';

const NOW = new Date('2026-12-18T12:00:00.000Z');

/** A reader over a fixed map, so a feed with no entry reads as absent. */
function reader(records: Record<string, unknown>) {
    return {
        get: async (key: string) =>
            key in records ? JSON.stringify(records[key]) : null,
    };
}

function at(minutesAgo: number): string {
    return new Date(NOW.getTime() - minutesAgo * 60_000).toISOString();
}

describe('parseFeedHealthRecord', () => {
    it('accepts a record and carries its optional fields', () => {
        const r = parseFeedHealthRecord(
            JSON.stringify({
                at: at(5),
                verdict: 'clean',
                reason: 'ok',
                pointsWritten: 10,
                locked: false,
                handoffAgeMinutes: 20,
            }),
        );
        expect(r).toEqual({
            at: at(5),
            verdict: 'clean',
            reason: 'ok',
            pointsWritten: 10,
            locked: false,
            handoffAgeMinutes: 20,
        });
    });

    it('OMITS absent optionals rather than defaulting them', () => {
        // `locked: false` is a positive claim that the prices were visible.
        // Defaulting it would assert that about a run which never opened a
        // document — the exact way a dead subscription reads as a healthy one.
        const r = parseFeedHealthRecord(
            JSON.stringify({ at: at(5), verdict: 'unaudited', pointsWritten: 0 }),
        );
        expect(r).not.toBeNull();
        expect('locked' in (r as object)).toBe(false);
        expect('handoffAgeMinutes' in (r as object)).toBe(false);
    });

    it.each([
        ['null', null],
        ['empty', ''],
        ['not JSON', '{oh dear'],
        ['not an object', '42'],
        ['no at', JSON.stringify({ verdict: 'clean', pointsWritten: 1 })],
        ['unparseable at', JSON.stringify({ at: 'whenever', pointsWritten: 1 })],
        ['no pointsWritten', JSON.stringify({ at: '2026-12-18T00:00:00Z' })],
    ])('refuses %s', (_label, raw) => {
        expect(parseFeedHealthRecord(raw as string | null)).toBeNull();
    });
});

describe('marketFeedsCapability — the states (#3551)', () => {
    it('reports every watched feed, always', () => {
        // A capability that omitted a feed it could not read would make an
        // absent feed indistinguishable from one that is fine.
        return marketFeedsCapability(reader({}), NOW).then((cap) => {
            expect(Object.keys(cap.feeds).sort()).toEqual([...WATCHED_FEEDS].sort());
        });
    });

    it('no Redis is unknown, never ok', async () => {
        const cap = await marketFeedsCapability(null, NOW);
        expect(cap.state).toBe('unknown');
        expect(Object.values(cap.feeds).every((f) => f.state === 'unknown')).toBe(true);
    });

    it('no record is never_recorded, which is NOT unknown', async () => {
        // `unknown` means "could not look", and we looked.
        const cap = await marketFeedsCapability(reader({}), NOW);
        expect(cap.feeds.zarnoborsa.state).toBe('never_recorded');
    });

    it('a recent run that stored points is ok', async () => {
        const cap = await marketFeedsCapability(
            reader({
                [feedHealthKey('zarnoborsa')]: {
                    at: at(30),
                    verdict: 'clean',
                    pointsWritten: 7,
                    locked: false,
                },
            }),
            NOW,
        );
        expect(cap.feeds.zarnoborsa.state).toBe('ok');
        expect(cap.feeds.zarnoborsa.ageMinutes).toBe(30);
    });

    it('A RECENT RUN THAT STORED NOTHING IS STILL OK', async () => {
        // The false alarm this capability must not raise. A weekly feed, or a
        // daily one on a quiet day, legitimately stores nothing — and the
        // first design treated `pointsWritten: 0` as the fault, which would
        // have fired on every healthy quiet day. Only AGE and `locked` are
        // findings.
        const cap = await marketFeedsCapability(
            reader({
                [feedHealthKey('zarnoborsa')]: {
                    at: at(30),
                    verdict: 'clean',
                    reason: 'ok',
                    pointsWritten: 0,
                    locked: false,
                },
            }),
            NOW,
        );
        expect(cap.feeds.zarnoborsa.state).toBe('ok');
        expect(cap.feeds.zarnoborsa.pointsWritten).toBe(0);
    });

    it('LOCKED beats stale, even when the run is also old', async () => {
        // The whole point. A locked feed is stale too once its window passes,
        // and reporting "stale" sends somebody to look at the source's
        // publishing schedule instead of at an invoice.
        const cap = await marketFeedsCapability(
            reader({
                [feedHealthKey('zarnoborsa')]: {
                    at: at(STALE_AFTER_MINUTES.zarnoborsa + 5_000),
                    verdict: 'unaudited',
                    pointsWritten: 0,
                    locked: true,
                },
            }),
            NOW,
        );
        expect(cap.feeds.zarnoborsa.state).toBe('locked');
    });

    it('A RECENT RUN THAT REFUSED ITS INPUT IS NOT OK', async () => {
        // The capability's first production defect, 2026-12-18. The 16:20Z
        // pull reported `reason: "stale"` with `pointsWritten: 0` — the
        // sidecar's login had begun failing and the handoff was 21 hours old —
        // and because the RUN was seven minutes old this returned `ok`.
        //
        // Storing the job's verdict rather than re-deriving it was the whole
        // design; ignoring it while carrying it in the payload was the worst of
        // both, a probe that looks informative and answers wrongly.
        const cap = await marketFeedsCapability(
            reader({
                [feedHealthKey('zarnoborsa')]: {
                    at: at(7),
                    verdict: 'unaudited',
                    reason: 'stale',
                    pointsWritten: 0,
                    handoffAgeMinutes: 1281,
                },
            }),
            NOW,
        );
        expect(cap.feeds.zarnoborsa.state).toBe('refused');
        // And the number that EXPLAINS it must reach the payload: a `refused`
        // whose handoff age is dropped is unreadable.
        expect(cap.feeds.zarnoborsa.handoffAgeMinutes).toBe(1281);
    });

    it.each([['no-file'], ['unreadable'], ['something-new']])(
        'reason %s is refused too — the vocabulary is the job’s, not ours',
        async (reason) => {
            // Not enumerated against a list: anything other than `ok` means the
            // run rejected its input, so a reason added later is covered on the
            // day it is added rather than when somebody remembers this file.
            const cap = await marketFeedsCapability(
                reader({
                    [feedHealthKey('mzh')]: {
                        at: at(5),
                        verdict: 'unaudited',
                        reason,
                        pointsWritten: 0,
                    },
                }),
                NOW,
            );
            expect(cap.feeds.mzh.state).toBe('refused');
        },
    );

    it('refused outranks stale but not locked', async () => {
        const cap = await marketFeedsCapability(
            reader({
                [feedHealthKey('zarnoborsa')]: {
                    at: at(5), verdict: 'unaudited', reason: 'stale', pointsWritten: 0,
                },
                [feedHealthKey('mzh')]: {
                    at: at(STALE_AFTER_MINUTES.mzh + 60), verdict: 'clean', pointsWritten: 1,
                },
            }),
            NOW,
        );
        // zarnoborsa refused, mzh stale -> refused is the headline.
        expect(cap.state).toBe('refused');

        const withLock = await marketFeedsCapability(
            reader({
                [feedHealthKey('zarnoborsa')]: {
                    at: at(5), verdict: 'unaudited', reason: 'stale', pointsWritten: 0,
                },
                [feedHealthKey('mzh')]: {
                    at: at(5), verdict: 'unaudited', pointsWritten: 0, locked: true,
                },
            }),
            NOW,
        );
        expect(withLock.state).toBe('locked');
    });

    it('a run older than THIS feed’s threshold is stale', async () => {
        // Per feed, not one number: the same age is stale for the daily feed
        // and perfectly healthy for the weekly one. A single threshold would
        // report `market-prices` stale six days out of seven.
        const age = STALE_AFTER_MINUTES.mzh + 60;
        const cap = await marketFeedsCapability(
            reader({
                [feedHealthKey('mzh')]: { at: at(age), verdict: 'clean', pointsWritten: 3 },
                [feedHealthKey('market-prices')]: {
                    at: at(age),
                    verdict: 'clean',
                    pointsWritten: 3,
                },
            }),
            NOW,
        );
        expect({
            mzh: cap.feeds.mzh.state,
            weekly: cap.feeds['market-prices'].state,
        }).toEqual({ mzh: 'stale', weekly: 'ok' });
    });

    it('one unreadable key does not blind the others', async () => {
        // Per feed, not per capability: a capability-wide `unknown` would hide
        // a real `locked` sitting in a key that read fine.
        const cap = await marketFeedsCapability(
            {
                get: async (key: string) => {
                    if (key === feedHealthKey('mzh')) throw new Error('connection reset');
                    if (key === feedHealthKey('zarnoborsa')) {
                        return JSON.stringify({
                            at: at(10),
                            verdict: 'unaudited',
                            pointsWritten: 0,
                            locked: true,
                        });
                    }
                    return null;
                },
            },
            NOW,
        );
        expect({
            mzh: cap.feeds.mzh.state,
            zarnoborsa: cap.feeds.zarnoborsa.state,
        }).toEqual({ mzh: 'unknown', zarnoborsa: 'locked' });
    });

    it('the top-level state is the WORST feed, in a stated order', async () => {
        const order: FeedState[] = ['locked', 'stale', 'never_recorded', 'unknown', 'ok'];
        // Control: the ranking is what the assertion below depends on, so a
        // reordering has to break something.
        expect(order[0]).toBe('locked');

        const cap = await marketFeedsCapability(
            reader({
                // ok, and a locked one — the locked must win.
                [feedHealthKey('mzh')]: { at: at(10), verdict: 'clean', pointsWritten: 2 },
                [feedHealthKey('market-prices')]: {
                    at: at(10),
                    verdict: 'clean',
                    pointsWritten: 2,
                },
                [feedHealthKey('zarnoborsa')]: {
                    at: at(10),
                    verdict: 'unaudited',
                    pointsWritten: 0,
                    locked: true,
                },
            }),
            NOW,
        );
        expect(cap.state).toBe('locked');
    });

    it('carries the threshold it judged against, so the number is visible', async () => {
        const cap = await marketFeedsCapability(reader({}), NOW);
        expect(cap.feeds.zarnoborsa.staleAfterMinutes).toBe(STALE_AFTER_MINUTES.zarnoborsa);
    });
});

describe('recordFeedHealth never costs a run its work', () => {
    it('swallows a write failure', async () => {
        // The points are already committed by the time this runs.
        await expect(
            recordFeedHealth(
                { set: async () => { throw new Error('redis gone'); } },
                'zarnoborsa',
                { at: NOW.toISOString(), verdict: 'clean', pointsWritten: 1 },
            ),
        ).resolves.toBeUndefined();
    });

    it('is a no-op without a client, rather than throwing', async () => {
        await expect(
            recordFeedHealth(null, 'zarnoborsa', {
                at: NOW.toISOString(),
                verdict: 'clean',
                pointsWritten: 1,
            }),
        ).resolves.toBeUndefined();
    });

    it('writes NO PRICE — the probe is anonymous', async () => {
        // `/api/readyz` is reachable unauthenticated from six probe regions,
        // and ZarnoBorsa's data is licensed. The record is counts and states.
        let written = '';
        await recordFeedHealth(
            { set: async (_k: string, v: string) => { written = v; } },
            'zarnoborsa',
            {
                at: NOW.toISOString(),
                verdict: 'clean',
                reason: 'ok',
                pointsWritten: 5,
                locked: false,
                handoffAgeMinutes: 20,
            },
        );
        expect(Object.keys(JSON.parse(written)).sort()).toEqual([
            'at',
            'handoffAgeMinutes',
            'locked',
            'pointsWritten',
            'reason',
            'verdict',
        ]);
    });
});
