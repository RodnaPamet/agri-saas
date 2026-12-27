/**
 * Roadmap-2 PR-4 — list-page editorial descriptions.
 *
 * Every list page in the product introduces itself in one editorial
 * sentence — not a count chip alone. The user lands on `/risks` and
 * reads, at the top, what the register is FOR. Premium products
 * frame; this PR adds the framing.
 *
 * What this ratchet locks in
 *   1. The seven canonical entity sections in `messages/en.json`
 *      each carry a `listDescription` key. Adding a new entity
 *      list page MUST extend the curated list below in the same
 *      diff.
 *   2. The seven adopting client files render the description
 *      slot — either via `description:` on `<EntityListPage>`'s
 *      header, via a `<Caption>` rendered after the
 *      `<Heading>`, or folded behind «ⓘ» with `<Explained>`.
 *      The page's exact composition stays open.
 *
 * Tone — every description is one declarative sentence ≤ 80
 * characters, capability-led ("Track and treat enterprise risk"
 * not "This is the risks page"). The ratchet does not police
 * the words — copy review owns that — but it asserts the slot
 * is filled.
 */
import { readCatalogue } from '../helpers/catalogue';
import * as fs from 'fs';
import * as path from 'path';

const ROOT = path.resolve(__dirname, '../..');
const read = (rel: string) => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

interface ClientFile {
    entity: string;
    file: string;
}

// The GRC teardown deleted the practices / policies / audits / findings
// list pages. CLIENTS was trimmed to the survivors at the time; ENTITIES
// was NOT, so this guard went on demanding a `listDescription` for four
// message sections whose pages no longer exist — and, once the i18n purge
// removed those sections, failed. The two lists are one list now, so they
// cannot drift apart again: a page that gains a description registers
// here once and both assertions pick it up.
const CLIENTS: ClientFile[] = [
    { entity: 'assets', file: 'src/app/t/[tenantSlug]/(app)/assets/AssetsClient.tsx' },
    { entity: 'evidence', file: 'src/app/t/[tenantSlug]/(app)/evidence/EvidenceClient.tsx' },
];

const ENTITIES = CLIENTS.map((c) => c.entity);

describe('List-page editorial descriptions (Roadmap-2 PR-4)', () => {
    // #2507. Both assertions below are `toEqual([])` over a loop, so both pass
    // if `CLIENTS` is ever emptied — and this file's own docblock records the
    // two lists drifting once already, when the GRC teardown trimmed one and
    // not the other.
    //
    // A DENOMINATOR rather than a content control, and the distinction is the
    // point: each loop body already fails on an empty READ (a missing section
    // lands in `missing`; a file with none of the four shapes lands in
    // `offenders`). What neither covers is an empty POPULATION, which is the
    // one thing a floor can see.
    it('ranges over the surviving list pages — the denominator both loops need', () => {
        console.log(
            `[list-page-descriptions] ${CLIENTS.length} list page(s): `
                + CLIENTS.map((c) => c.entity).join(', '),
        );
        expect(CLIENTS.length).toBeGreaterThanOrEqual(2);
        expect(ENTITIES).toEqual(CLIENTS.map((c) => c.entity));
    });

    it('each entity section in messages/en.json carries a listDescription', () => {
        const messages = (readCatalogue('en') as unknown as Record<string, Record<string, string>>);
        const missing: string[] = [];
        for (const entity of ENTITIES) {
            const section = messages[entity];
            if (!section || typeof section.listDescription !== 'string') {
                missing.push(entity);
            }
        }
        if (missing.length > 0) {
            throw new Error(
                `Missing listDescription on these messages/en.json sections: ${missing.join(', ')}.\n\nAdd a one-sentence editorial framing under each: '<entity>': { ..., listDescription: '...' }.`,
            );
        }
        expect(missing).toEqual([]);
    });

    it('each list-page client renders the description slot', () => {
        const offenders: string[] = [];
        for (const { entity, file } of CLIENTS) {
            const src = read(file);
            // Five valid shapes:
            //   (a) EntityListPage `description:` slot — used by
            //       practices + policies.
            //   (a') PageHeader `description=` JSX prop — R9-PR1
            //       migration shape. Same semantics as (a) but
            //       authored as a React prop, not an object key.
            //   (b) PR-11 Calendar-style `<p>` subtitle directly
            //       under the heading — used by every raw-Heading
            //       page after PR-11 retired the count chip.
            //   (c) Legacy `<Caption>` mount — preserved as a
            //       valid shape for pages that haven't yet
            //       migrated to (b).
            //   (d) `<Explained>` around the heading: the sentence
            //       behind «ⓘ» (owner, 2026-12-27).
            const usesEntityListPageDescription =
                /description[:=]\s*\{?(t\.listDescription|t\(['"]listDescription['"]\)|['"][^'"]+['"])/.test(
                    src,
                );
            const usesPSubtitle =
                /<p[^>]*text-content-muted[^>]*>\s*\{?\s*(t\.listDescription|t\(['"]listDescription['"]\))/.test(
                    src,
                );
            const usesCaptionMount =
                /<Caption[^>]*>\s*\{?\s*(t\.listDescription|t\(['"]listDescription['"]\))/.test(
                    src,
                );
            const usesExplained =
                /<Explained[^\n]*<Heading[^\n]*>\s*\{\s*(t\.listDescription|t\(['"]listDescription['"]\))/.test(
                    src,
                );
            if (!usesEntityListPageDescription && !usesPSubtitle && !usesCaptionMount && !usesExplained) {
                offenders.push(`${entity} (${file})`);
            }
        }
        if (offenders.length > 0) {
            throw new Error(
                `These list pages do not render the editorial description slot:\n  ${offenders.join('\n  ')}\n\nAdd either: (a) <EntityListPage header={{ description: ... }}>, (b) a <p className="text-sm text-content-muted mt-1"> below the <Heading> referencing t.listDescription, (c) the legacy <Caption> mount, OR (d) <Explained title={<Heading …>}> around it.`,
            );
        }
        expect(offenders).toEqual([]);
    });
});
