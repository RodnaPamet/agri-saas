/**
 * Guard: every watched market feed has a threshold, a writer, and no price —
 * #3551.
 *
 * ## The failure it exists for
 *
 * A feed declared in `WATCHED_FEEDS` with nothing writing its record reports
 * `never_recorded` for ever. That is the worst available state for a probe,
 * because `never_recorded` legitimately means "only just deployed" — so a feed
 * nobody wired looks exactly like one that is fine and new, and the capability
 * becomes a thing operators learn to ignore. #3551 argues against probes that
 * are never green; this is the check that stops one being created.
 *
 * ## And the anonymity contract, which is not a style rule
 *
 * `/api/readyz` is the GCP uptime check's target, reachable unauthenticated
 * from six probe regions. ZarnoBorsa's data is licensed and #3081's ruling (d)
 * is about publishing it with consent. A price in this record would be
 * published to anybody who curls the probe — so the record's field list is
 * asserted, not merely intended.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';
import {
    STALE_AFTER_MINUTES,
    WATCHED_FEEDS,
} from '../../src/lib/market/feed-health-record';

const ROOT = path.resolve(__dirname, '../..');

/** Feeds some job actually records, derived from the call sites. */
function recordedFeeds(): { feed: string; file: string }[] {
    const files = collectSourceFiles({
        roots: ['src/app-layer/jobs'],
        extensions: ['.ts'],
        // A floor: a scan over nothing would report every feed unwired, or —
        // worse, since the assertion is a subset check — every feed wired.
        floor: 40,
    });
    const out: { feed: string; file: string }[] = [];
    for (const abs of files) {
        // Comments blanked, strings kept: the feed name IS a string literal,
        // and a docblock naming `recordFeedHealth` is not a call. Three of
        // these files explain the wrapper in prose directly above the call.
        const src = blankNonCode(fs.readFileSync(abs, 'utf8'));
        for (const m of src.matchAll(/recordFeedHealth\(\s*[^,]+,\s*'([a-z-]+)'/g)) {
            out.push({ feed: m[1], file: path.relative(ROOT, abs) });
        }
    }
    return out;
}

describe('market feed health is complete (#3551)', () => {
    const recorded = recordedFeeds();

    it('reports what it covers', () => {
        console.log(
            `[market-feed-health] ${WATCHED_FEEDS.length} watched feed(s): `
                + `${[...WATCHED_FEEDS].join(', ')}; `
                + `${recorded.length} write site(s) in `
                + `${new Set(recorded.map((r) => r.file)).size} job(s)`,
        );
        expect(WATCHED_FEEDS.length).toBeGreaterThanOrEqual(1);
        // A floor on the DETECTOR. Zero write sites and a fully-wired set read
        // identically to the subset assertion below.
        expect(recorded.length).toBeGreaterThanOrEqual(1);
    });

    it('every watched feed has a staleness threshold', () => {
        // `tsc` enforces the key set, so this is about the VALUE: a zero or
        // missing threshold would make the feed permanently stale.
        const bad = WATCHED_FEEDS.filter(
            (f) => !Number.isFinite(STALE_AFTER_MINUTES[f]) || STALE_AFTER_MINUTES[f] <= 0,
        );
        expect(bad).toEqual([]);
    });

    it('every watched feed has a JOB THAT RECORDS IT', () => {
        const wired = new Set(recorded.map((r) => r.feed));
        const unwired = WATCHED_FEEDS.filter((f) => !wired.has(f));
        expect(unwired).toEqual([]);
    });

    it('nothing records a feed that is not watched', () => {
        // The other direction: a typo'd source writes a key nothing reads, so
        // the feed looks unwired while a record accumulates under a name the
        // capability never asks for.
        const watched = new Set<string>(WATCHED_FEEDS);
        expect(recorded.filter((r) => !watched.has(r.feed))).toEqual([]);
    });

    it('the record carries NO PRICE — the probe is anonymous', () => {
        const src = blankNonCode(
            fs.readFileSync(path.join(ROOT, 'src/lib/market/feed-health-record.ts'), 'utf8'),
            { strings: true },
        );
        // Anchored on the BRACE. `indexOf('interface FeedHealthRecord')` matches
        // `interface FeedHealthRecordReader`, which is declared earlier — so the
        // first draft of this scanned the reader interface and passed while a
        // `lastPrice` field sat in the record. Found by mutation, which is the
        // only thing that could have found it: both slices are non-empty and
        // the assertion is a negative.
        const start = src.search(/interface FeedHealthRecord\s*\{/);
        expect(start).toBeGreaterThan(-1);
        const body = src.slice(start);
        const iface = body.slice(0, body.indexOf('}'));
        // A floor on the SLICE: the interface has six fields, so a slice that
        // collapsed to nothing would satisfy every negative below.
        expect(iface.split('\n').length).toBeGreaterThanOrEqual(5);
        // Comments AND strings blanked here, deliberately: the docblock above
        // this interface says the word "price" four times while arguing that
        // none may appear, so a raw scan would report the prohibition as a
        // violation of itself.
        for (const banned of ['price', 'amount', 'currency', 'bgn', 'eur', 'value']) {
            expect({ banned, found: iface.toLowerCase().includes(banned) }).toEqual({
                banned,
                found: false,
            });
        }
    });

    it('the capability is wired into readyz', () => {
        // A capability nothing emits is unreachable — #2844's shape. The
        // documentation guard checks the spec; this checks the route.
        const route = blankNonCode(
            fs.readFileSync(path.join(ROOT, 'src/app/api/readyz/route.ts'), 'utf8'),
        );
        expect(route).toContain('marketFeedsCapability(');
        expect(route).toMatch(/\n\s+marketFeeds,/);
    });

    it('CONTROL: the detector finds a crafted call and ignores a commented one', () => {
        const real = "await recordFeedHealth(getRedis(), 'zarnoborsa', { at, verdict, pointsWritten });";
        expect([...real.matchAll(/recordFeedHealth\(\s*[^,]+,\s*'([a-z-]+)'/g)].map((m) => m[1]))
            .toEqual(['zarnoborsa']);

        const commented = blankNonCode("// recordFeedHealth(r, 'mzh', x);\nconst a = 1;\n");
        expect([...commented.matchAll(/recordFeedHealth\(\s*[^,]+,\s*'([a-z-]+)'/g)])
            .toHaveLength(0);
    });
});
