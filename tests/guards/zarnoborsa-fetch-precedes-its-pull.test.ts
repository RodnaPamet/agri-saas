/**
 * Guard: the ZarnoBorsa sidecar fetches BEFORE the job that ingests it, and
 * never in a loop — #3554.
 *
 * ## Two artefacts that have to agree, in two different files
 *
 * `deploy/docker-compose.vm.yml` runs a browser fetch into a handoff file;
 * `src/app-layer/jobs/schedules.ts` runs `zarnoborsa-pull` to ingest it. The
 * twenty minutes between them is the entire contract, and nothing related the
 * two until this file: one is a shell loop in YAML, the other a BullMQ cron.
 *
 * They disagreed for four weeks. The service set `TZ: Europe/Sofia` and
 * targeted `08 13 18`, while the image ships no tzdata — `/etc/localtime` does
 * not exist — so the zone could not be resolved, the container ran on UTC, and
 * `date` printed `Europe` as the abbreviation, which looks configured. The
 * fetch therefore ran at 08/13/18 UTC and the pull at 06:20/11:20/16:20 UTC,
 * so **the fetch happened 100 minutes AFTER the pull meant to consume it** and
 * every pull read the previous window's file. Measured: an 11h 21m old handoff
 * at the 06:20Z run on 2026-12-18.
 *
 * ## And the loop fetched ~40 times per window
 *
 * The old command slept a bare 60s after fetching, and skipped its own
 * "sleep until tomorrow" branch whenever the current hour WAS a scheduled one —
 * so inside a window it re-fetched every ~90 seconds. Measured from the live
 * log: 20 fetches between 18:30 and 18:59, roughly 240 page loads a day
 * against a paid third party whose written permission #3081 is about.
 *
 * ## What this asserts, and what it deliberately does not
 *
 * It does not check that the hours are any PARTICULAR value — that is a
 * product choice about when a Bulgarian grain market is worth reading. It
 * checks the RELATION: same hours, pull strictly later in the hour, no bare
 * re-fetch sleep, and no `TZ` on a service whose windows are computed with
 * `date -u`.
 */
import fs from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const COMPOSE = path.join(ROOT, 'deploy/docker-compose.vm.yml');
const SCHEDULES = path.join(ROOT, 'src/app-layer/jobs/schedules.ts');

/** The `zarnoborsa` service block, from its key to the next top-level service. */
function serviceBlock(): string {
    const yml = fs.readFileSync(COMPOSE, 'utf8');
    const start = yml.indexOf('\n  zarnoborsa:');
    expect(start).toBeGreaterThan(-1);
    const rest = yml.slice(start + 1);
    const next = rest.search(/\n {2}[a-z][a-z0-9-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next);
}

/** The hours its `for h in …` loop targets. */
function fetchHours(block: string): number[] {
    const m = /for h in ([0-9 ]+); do/.exec(block);
    expect(m).not.toBeNull();
    return (m?.[1] ?? '')
        .trim()
        .split(/\s+/)
        .map((h) => Number.parseInt(h, 10));
}

/** `zarnoborsa-pull`'s cron, as [minute, hours]. */
function pullSchedule(): { minute: number; hours: number[] } {
    // Comments blanked: this repo's schedule file explains several patterns in
    // prose, and a pattern QUOTED in a docblock is not a schedule. Strings are
    // kept — the pattern IS a string literal.
    const src = blankNonCode(fs.readFileSync(SCHEDULES, 'utf8'));
    const idx = src.indexOf("name: 'zarnoborsa-pull'");
    expect(idx).toBeGreaterThan(-1);
    const m = /pattern: '([^']+)'/.exec(src.slice(idx));
    expect(m).not.toBeNull();
    const [minute, hourField] = (m?.[1] ?? '').split(' ');
    return {
        minute: Number.parseInt(minute, 10),
        hours: hourField.split(',').map((h) => Number.parseInt(h, 10)),
    };
}

describe('the ZarnoBorsa fetch precedes its pull (#3554)', () => {
    const block = serviceBlock();
    const fetchAt = fetchHours(block);
    const pull = pullSchedule();

    it('reports the pairing it checks', () => {
        console.log(
            `[zarnoborsa-windows] fetch at ${fetchAt.join('/')}:00 UTC; `
                + `pull at ${pull.hours.join('/')}:${String(pull.minute).padStart(2, '0')} UTC`,
        );
        // A floor on the DETECTOR: an empty hour list would satisfy the
        // set-equality assertion below against the pull's, vacuously.
        expect(fetchAt.length).toBeGreaterThanOrEqual(1);
        expect(pull.hours.length).toBeGreaterThanOrEqual(1);
    });

    it('fetch and pull run in the SAME hours', () => {
        expect([...fetchAt].sort((a, b) => a - b)).toEqual(
            [...pull.hours].sort((a, b) => a - b),
        );
    });

    it('the pull runs LATER in the hour than the fetch', () => {
        // The fetch is at :00 by construction (`$h:00`), so any pull minute
        // above zero puts the ingest after the thing it ingests. Zero would
        // make them race; the four weeks this guard was written for had the
        // fetch a full hour and 40 minutes LATE, which no minute comparison
        // alone would have caught — hence the hour equality above.
        expect(block).toContain('$h:00');
        expect(pull.minute).toBeGreaterThan(0);
        expect(pull.minute).toBeLessThan(60);
    });

    it('the loop sleeps to the next WINDOW, never a fixed interval', () => {
        // The busy-loop shape: a bare `sleep <small>` after the fetch, which
        // re-ran it every ~90s for the whole window. The sleep must be
        // computed from a target, so the only `sleep` permitted here is one
        // whose argument is an expression.
        const sleeps = [...block.matchAll(/sleep ([^\s;]+)/g)].map((m) => m[1]);
        expect(sleeps.length).toBeGreaterThanOrEqual(1);
        expect(sleeps.filter((s) => /^\d+$/.test(s))).toEqual([]);
    });

    it('computes its windows in UTC, and carries no TZ to be ignored', () => {
        // `TZ` was SET and never honoured, which is worse than absent: it reads
        // as configured. With `date -u` there is nothing for a zone to change.
        expect(block).toContain('date -u');
        expect(block).not.toMatch(/^\s*TZ:/m);
    });

    it('CONTROL: the detector recognises the shape it was written against', () => {
        // Without this, the assertions above are statements about whatever the
        // current file happens to contain.
        const old = `
            for h in 08 13 18; do
              now=$(date +%s); target=$(date -d "today $h:00" +%s);
            done;
            node fetch.mjs || true;
            sleep 60;
        `;
        expect(fetchHours(old)).toEqual([8, 13, 18]);
        const sleeps = [...old.matchAll(/sleep ([^\s;]+)/g)].map((m) => m[1]);
        expect(sleeps.filter((s) => /^\d+$/.test(s))).toEqual(['60']);
        // And the fixed sleep is what the live block must not have.
        expect(old).not.toContain('date -u');
    });
});
