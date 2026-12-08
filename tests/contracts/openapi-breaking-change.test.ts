/**
 * The breaking-change guard, and the mutation proof that it is calibrated.
 *
 * Two failure modes, and this file exists to rule out BOTH:
 *
 *   1. Too loose — a removed field ships and breaks every installed app. An
 *      App Store binary cannot be rolled back the way a Watchtower-updated
 *      image can, so the only fast remedy is a server revert.
 *   2. Too strict — every new optional field trips the guard, people route
 *      around it, and it protects nothing. Not hypothetical here: the OI-3
 *      auth guard hard-pinned an action version and reddened on routine
 *      Dependabot bumps until #599 relaxed it. A contract guard that cries
 *      wolf earns the same contempt.
 *
 * So the additive cases below are as load-bearing as the breaking ones.
 *
 * A THIRD failure mode was found later and lives in its own file. This one
 * calibrates the CLASSES; it said nothing about the classifier's field of view,
 * and the field of view turned out to be one level deep — 293 of 1575 described
 * property sites outside the gate, reading as green (#1214). See
 * `openapi-breaking-depth.test.ts`. Keep both: classes and depth are
 * independent axes, and neither assertion subsumes the other.
 */
import * as fs from 'fs';
import * as path from 'path';
import { buildOpenApiDoc, serializeDoc } from '../../scripts/openapi-build';
import { findBreakingChanges } from '../../scripts/openapi-breaking';
import { API_CONTRACT_VERSION } from '../../src/lib/api/contract-version';
import {
    ACKNOWLEDGED_BREAKING_CHANGES,
    unacknowledged,
} from './acknowledged-breaking-changes';
import {
    baseSha,
    blobPresentAt,
    commitPresent,
    readFileAtSha,
    requireBase,
} from '../helpers/ratchet-base';

const COMMITTED = path.resolve(__dirname, '../../src/generated/openapi.json');

function schemaSpec(schemas: Record<string, unknown>) {
    return { components: { schemas } };
}

/**
 * A spec with real paths, so the classifier can tell a REQUEST schema from a
 * RESPONSE one. `schemaSpec` above deliberately has no paths — see the
 * no-information case below for why that still gets the strict rule.
 */
function pathSpec(schemas: Record<string, unknown>, opts: { reqRef?: string; resRef?: string }) {
    const op: Record<string, unknown> = {
        responses: opts.resRef
            ? { 200: { content: { 'application/json': { schema: { $ref: `#/components/schemas/${opts.resRef}` } } } } }
            : {},
    };
    if (opts.reqRef) {
        op.requestBody = {
            content: { 'application/json': { schema: { $ref: `#/components/schemas/${opts.reqRef}` } } },
        };
    }
    return { paths: { '/thing': { post: op } }, components: { schemas } };
}

describe('"now required" depends on WHO produces the object', () => {
    /**
     * A property becoming required breaks only a client that PRODUCES the
     * object. On a response the same change is additive — the server promises
     * more and every existing client keeps working.
     *
     * Without this distinction every field added to a response read as
     * breaking, which pushes authors to publish response fields as OPTIONAL
     * when the server always sends them. A contract weaker than reality is its
     * own defect: it makes every client write defensive code for a case that
     * cannot happen. Found by #1298 adding `senderUserId` / `fromMyFarm` to
     * `ExchangeMessage`, which is response-only (the send body is a separate
     * `SendExchangeMessage` schema).
     */
    const loose = { type: 'object', properties: { a: { type: 'string' } } };
    const strictReq = { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] };

    it('is SILENT when the schema is only ever a RESPONSE', () => {
        const before = pathSpec({ Thing: loose }, { resRef: 'Thing' });
        const after = pathSpec({ Thing: strictReq }, { resRef: 'Thing' });
        expect(findBreakingChanges(before, after)).toEqual([]);
    });

    it('still FLAGS it when a client can send the schema', () => {
        // The positive control. Without it, the test above would also pass on a
        // classifier that stopped reporting the rule entirely.
        const before = pathSpec({ Thing: loose }, { reqRef: 'Thing' });
        const after = pathSpec({ Thing: strictReq }, { reqRef: 'Thing' });
        const found = findBreakingChanges(before, after);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('property-now-required');
    });

    it('treats a schema reachable from BOTH as a request schema', () => {
        // Conservative in the right direction: being readable is no reason to
        // stop protecting the clients that also write it.
        const before = pathSpec({ Thing: loose }, { reqRef: 'Thing', resRef: 'Thing' });
        const after = pathSpec({ Thing: strictReq }, { reqRef: 'Thing', resRef: 'Thing' });
        expect(findBreakingChanges(before, after)).toHaveLength(1);
    });

    it('follows a $ref THROUGH a request wrapper', () => {
        // A request body usually refs a wrapper whose properties ref further
        // schemas; the inner one is just as sendable.
        const wrap = { type: 'object', properties: { inner: { $ref: '#/components/schemas/Inner' } } };
        const before = pathSpec({ Wrap: wrap, Inner: loose }, { reqRef: 'Wrap' });
        const after = pathSpec({ Wrap: wrap, Inner: strictReq }, { reqRef: 'Wrap' });
        expect(findBreakingChanges(before, after)).toHaveLength(1);
    });

    it('ABSENCE OF INFORMATION IS NOT PERMISSION: a bare schema map is STRICT', () => {
        // The two absences differ. A document WITH paths that no requestBody
        // reaches is genuinely response-only — that absence is evidence. A bare
        // `components.schemas` map, which every hand-built fixture here is,
        // says nothing about who produces what, so the strict rule applies: a
        // safety gate must fail toward REPORTING.
        const before = schemaSpec({ Thing: loose });
        const after = schemaSpec({ Thing: strictReq });
        expect(findBreakingChanges(before, after)).toHaveLength(1);
    });
});

describe('breaking-change classifier — the BREAKING cases', () => {
    it('flags a REMOVED schema', () => {
        const before = schemaSpec({ Thing: { type: 'object', properties: { a: { type: 'string' } } } });
        const after = schemaSpec({});
        const found = findBreakingChanges(before, after);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('schema-removed');
    });

    it('flags a REMOVED property — the canonical case from the DONE WHEN', () => {
        const before = schemaSpec({
            Thing: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
        });
        const after = schemaSpec({ Thing: { type: 'object', properties: { a: { type: 'string' } } } });
        const found = findBreakingChanges(before, after);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('property-removed');
        expect(found[0].property).toBe('b');
    });

    it('flags a property BECOMING REQUIRED', () => {
        const before = schemaSpec({ Thing: { type: 'object', properties: { a: { type: 'string' } } } });
        const after = schemaSpec({
            Thing: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
        });
        const found = findBreakingChanges(before, after);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('property-now-required');
    });

    it('flags a NARROWED enum', () => {
        const before = schemaSpec({
            Thing: { type: 'object', properties: { s: { type: 'string', enum: ['A', 'B', 'C'] } } },
        });
        const after = schemaSpec({
            Thing: { type: 'object', properties: { s: { type: 'string', enum: ['A', 'B'] } } },
        });
        const found = findBreakingChanges(before, after);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('enum-narrowed');
    });

    it('flags a CHANGED type', () => {
        const before = schemaSpec({ Thing: { type: 'object', properties: { n: { type: 'string' } } } });
        const after = schemaSpec({ Thing: { type: 'object', properties: { n: { type: 'number' } } } });
        const found = findBreakingChanges(before, after);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('type-changed');
    });
});

describe('breaking-change classifier — the ADDITIVE cases must stay SILENT', () => {
    // These matter as much as the ones above. A guard that fires here is a
    // guard people disable.
    it('a NEW schema is not breaking', () => {
        const before = schemaSpec({ A: { type: 'object', properties: {} } });
        const after = schemaSpec({ A: { type: 'object', properties: {} }, B: { type: 'object', properties: {} } });
        expect(findBreakingChanges(before, after)).toEqual([]);
    });

    it('a NEW OPTIONAL property is not breaking — the DONE WHEN case', () => {
        const before = schemaSpec({ Thing: { type: 'object', properties: { a: { type: 'string' } } } });
        const after = schemaSpec({
            Thing: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } },
        });
        expect(findBreakingChanges(before, after)).toEqual([]);
    });

    it('a WIDENED enum is not breaking', () => {
        const before = schemaSpec({
            Thing: { type: 'object', properties: { s: { type: 'string', enum: ['A'] } } },
        });
        const after = schemaSpec({
            Thing: { type: 'object', properties: { s: { type: 'string', enum: ['A', 'B'] } } },
        });
        expect(findBreakingChanges(before, after)).toEqual([]);
    });

    /**
     * Widening is additive one way and breaking the other — #3437.
     *
     * This case used to be `expect(...).toEqual([])` on a bare schema map,
     * under the comment "a superset still decodes everything the old client
     * could send". True of a REQUEST, and the exact opposite on a RESPONSE: a
     * server that may now answer `null` breaks every client decoding a
     * number. #3293 made precisely that change to
     * `AutomationRuleEvidence.successRate` and this gate reported nothing.
     *
     * So the case splits by direction, the same way `property-now-required`
     * already did one level up — and in the mirror image, which is what makes
     * the pair worth reading together.
     */
    const widened = { type: 'object', properties: { a: { type: ['string', 'null'] } } };
    const narrow = { type: 'object', properties: { a: { type: 'string' } } };

    it('a WIDENED type is not breaking on a REQUEST — a server accepting more breaks nobody', () => {
        const before = pathSpec({ Thing: narrow }, { reqRef: 'Thing' });
        const after = pathSpec({ Thing: widened }, { reqRef: 'Thing' });
        expect(findBreakingChanges(before, after)).toEqual([]);
    });

    it('a WIDENED type IS breaking on a RESPONSE — the #3437 case', () => {
        const before = pathSpec({ Thing: narrow }, { resRef: 'Thing' });
        const after = pathSpec({ Thing: widened }, { resRef: 'Thing' });
        const found = findBreakingChanges(before, after);
        expect(found.map((f) => f.kind)).toEqual(['nullable-widened']);
        // The message has to name what the client was decoding, because that
        // is the fact a reader needs to judge the blast radius.
        expect(found[0].detail).toMatch(/may now be null/);
        expect(found[0].detail).toMatch(/string/);
    });

    it('a schema reachable from BOTH is breaking — readable wins here', () => {
        // The mirror of `treats a schema reachable from BOTH as a request
        // schema`: each rule takes the direction that makes it REPORT, because
        // a schema that is both sent and read has clients of both kinds.
        const before = pathSpec({ Thing: narrow }, { reqRef: 'Thing', resRef: 'Thing' });
        const after = pathSpec({ Thing: widened }, { reqRef: 'Thing', resRef: 'Thing' });
        expect(findBreakingChanges(before, after).map((f) => f.kind)).toEqual(['nullable-widened']);
    });

    it('a bare schema map is STRICT here too — absence of information is not permission', () => {
        // `schemaSpec` has no paths, so nothing says who produces this object.
        // The sibling rule already fails toward reporting on that input; so
        // does this one, or a schema-only caller would be silently exempt.
        expect(findBreakingChanges(schemaSpec({ Thing: narrow }), schemaSpec({ Thing: widened })))
            .toHaveLength(1);
    });

    it('a type set that ALREADY admitted null is not breaking when it stays', () => {
        // The control that keeps the rule about the TRANSITION. Without it,
        // "reports every nullable response property" would pass the case above.
        const spec = pathSpec({ Thing: widened }, { resRef: 'Thing' });
        expect(findBreakingChanges(spec, spec)).toEqual([]);
    });

    it('NARROWING on a response is still the old `type-changed`, not the new kind', () => {
        // The reverse edit, so the two rules cannot be collapsed: losing a
        // type breaks a sender and is reported as before.
        const before = pathSpec({ Thing: widened }, { reqRef: 'Thing' });
        const after = pathSpec({ Thing: narrow }, { reqRef: 'Thing' });
        expect(findBreakingChanges(before, after).map((f) => f.kind)).toEqual(['type-changed']);
    });

    it('the `anyOf` nullability spelling is NOT reported, and that is a decision', () => {
        // Measured on the committed spec: `type: [T, "null"]` appears 1349
        // times, the `anyOf` member form 60. The second is deliberately out of
        // scope because #1109 MOVED a nullability from a named schema's root
        // out to its referencing site — shape-preserving, and visible at that
        // site as exactly this form. A rule firing on it would redden a pure
        // relocation, which is how a merge gate gets switched off. Pinned so
        // the gap is a recorded decision rather than something that looks
        // forgotten; tracked separately.
        const before = pathSpec(
            { Thing: { type: 'object', properties: { a: { $ref: '#/components/schemas/Leaf' } } }, Leaf: { type: 'string' } },
            { resRef: 'Thing' },
        );
        const after = pathSpec(
            {
                Thing: {
                    type: 'object',
                    properties: { a: { anyOf: [{ $ref: '#/components/schemas/Leaf' }, { type: 'null' }] } },
                },
                Leaf: { type: 'string' },
            },
            { resRef: 'Thing' },
        );
        expect(findBreakingChanges(before, after)).toEqual([]);
    });

    it('a description-only change is not breaking', () => {
        const before = schemaSpec({ Thing: { type: 'object', properties: { a: { type: 'string' } } } });
        const after = schemaSpec({
            Thing: { type: 'object', properties: { a: { type: 'string', description: 'now documented' } } },
        });
        expect(findBreakingChanges(before, after)).toEqual([]);
    });

    it('a property that was ALREADY required staying required is not breaking', () => {
        const s = { Thing: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } };
        expect(findBreakingChanges(schemaSpec(s), schemaSpec(s))).toEqual([]);
    });
});

describe('the guard, against the real committed spec', () => {
    // The committed spec lives in the SAME test runtime as the generator
    // (scripts/generate-openapi.ts delegates to Jest precisely so the writer
    // and verifier share one module-loading path) — so a comparison here
    // cannot drift for reasons unrelated to the API.
    const committed = JSON.parse(fs.readFileSync(COMMITTED, 'utf-8'));
    const generated = JSON.parse(serializeDoc(buildOpenApiDoc({ verbose: false })));

    // ── This pair is a DRIFT check, not the breaking-change gate (#1228) ──
    //
    // `committed` is read from the WORKING TREE, and `generated` is built from
    // that same tree's source. A PR that breaks the contract and regenerates
    // the spec — which is step 1 of the documented procedure in ci.yml, and
    // enforced for schema dirs by `scripts/check-openapi-sync.sh` — makes the
    // two sides equal. The comparison then holds a tree against ITSELF and
    // reports `[]` no matter what the API did.
    //
    // So this `it` keeps its value but not its old NAME: it proves the
    // committed artifact matches what the generator emits, which is a real
    // thing to know and is why a stale commit of the spec is caught. It is
    // not, and never was, evidence that no breaking change shipped. The gate
    // that is lives in the next describe, against the PR's BASE.
    it('the committed spec matches what the generator emits (drift, not breakage)', () => {
        const found = findBreakingChanges(committed, generated);
        expect({ breaking: found }).toEqual({ breaking: [] });
    });

    it('MUTATION PROOF: deleting a real DEPTH-0 field from the real spec IS caught', () => {
        // Proves the gate above is not vacuously passing because the two specs
        // happen to be identical. Removes an actual property from an actual
        // schema and asserts the classifier notices.
        //
        // This used to pick its victim with `Object.keys(props)[0]` — a
        // TOP-LEVEL key by construction — and that is precisely why it passed
        // for months while every NESTED property sat outside the gate (#1214).
        // The victim is now chosen by SEARCHING for a depth-0 leaf and the
        // choice is asserted, so "depth 0" is a stated property of this proof
        // rather than an accident of which key came first. The nested half of
        // the calibration lives in `openapi-breaking-depth.test.ts`; the two
        // files together are the proof, and neither is sufficient alone.
        const name = Object.keys(committed.components.schemas).find((n) => {
            const props = committed.components.schemas[n].properties;
            return props && Object.keys(props).some((p) => typeof props[p]?.type === 'string');
        });
        expect(name).toBeDefined();

        const mutated = JSON.parse(JSON.stringify(committed));
        const props = mutated.components.schemas[name!].properties;
        const victim = Object.keys(props).find((p) => typeof props[p]?.type === 'string')!;
        // The victim is a depth-0 LEAF: directly under `properties`, and not
        // itself an object with properties of its own.
        expect(Object.keys(committed.components.schemas[name!].properties)).toContain(victim);
        expect(props[victim].properties).toBeUndefined();
        delete props[victim];

        const found = findBreakingChanges(committed, mutated);
        expect(found.length).toBeGreaterThan(0);
        expect(found[0].kind).toBe('property-removed');
        expect(found[0].property).toBe(victim);
    });

    it('MUTATION PROOF: widening a real RESPONSE property to nullable IS caught — #3437', () => {
        // The edit #3293 actually made, replayed on the real spec. Before this
        // rule the classifier reported `breaking: []` for it, with all eleven
        // contract suites green — and a client decoding a number breaks on
        // `null` either way, which is why it belongs with `property-removed`
        // rather than beside it.
        //
        // The victim is DERIVED, not picked by key order: a schema directly
        // referenced from a `responses` node and from no `requestBody`, with a
        // non-nullable scalar leaf. Both halves of that choice are asserted
        // below, so "a response property" is a stated property of this proof
        // rather than an accident — the lesson the depth-0 proof above paid
        // for, where `Object.keys(props)[0]` was a top-level key by
        // construction and hid every nested property for months.
        //
        // My first draft wrote this filter as `(n) => !inRequests(n) || true`,
        // which cannot filter anything. It passed, which is the point: a
        // control that cannot express failure reads exactly like one that
        // works.
        const refsUnder = (node: unknown, into: Set<string>): void => {
            if (!node || typeof node !== 'object') return;
            if (Array.isArray(node)) {
                for (const v of node) refsUnder(v, into);
                return;
            }
            for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
                if (k === '$ref' && typeof v === 'string') into.add(v.split('/').pop()!);
                else refsUnder(v, into);
            }
        };
        const fromResponses = new Set<string>();
        const fromRequests = new Set<string>();
        for (const item of Object.values(committed.paths ?? {})) {
            for (const op of Object.values(item as Record<string, unknown>)) {
                if (!op || typeof op !== 'object') continue;
                refsUnder((op as Record<string, unknown>).responses, fromResponses);
                refsUnder((op as Record<string, unknown>).requestBody, fromRequests);
            }
        }
        // Floors on the derivation itself: either set coming back empty would
        // make the search below select on nothing.
        expect(fromResponses.size).toBeGreaterThan(50);
        expect(fromRequests.size).toBeGreaterThan(10);

        const scalarLeaf = (n: string): string | undefined => {
            const props = committed.components.schemas[n]?.properties;
            if (!props) return undefined;
            return Object.keys(props).find(
                (p) => typeof props[p]?.type === 'string' && props[p].type !== 'null',
            );
        };
        const name = [...fromResponses]
            .filter((n) => !fromRequests.has(n))
            .find((n) => scalarLeaf(n) !== undefined);
        expect(name).toBeDefined();

        // The asserted choice: referenced from a response, by no request.
        expect(fromResponses.has(name!)).toBe(true);
        expect(fromRequests.has(name!)).toBe(false);

        const mutated = JSON.parse(JSON.stringify(committed));
        const props = mutated.components.schemas[name!].properties;
        const victim = scalarLeaf(name!)!;
        const was = props[victim].type;
        // Precondition, asserted: it did NOT already admit null, or the
        // mutation would be a no-op and this proof would pass over nothing.
        expect(was).not.toBe('null');
        props[victim].type = [was, 'null'];

        const found = findBreakingChanges(committed, mutated);
        const widenings = found.filter((f) => f.kind === 'nullable-widened');
        expect(widenings.length).toBeGreaterThan(0);
        expect(widenings[0].property).toBe(victim);
        expect(widenings[0].detail).toMatch(/may now be null/);
    });

    it('MUTATION PROOF: adding an optional field to the real spec is NOT caught', () => {
        const mutated = JSON.parse(JSON.stringify(committed));
        const name = Object.keys(mutated.components.schemas)[0];
        mutated.components.schemas[name].properties = {
            ...mutated.components.schemas[name].properties,
            aBrandNewOptionalField: { type: 'string' },
        };
        expect(findBreakingChanges(committed, mutated)).toEqual([]);
    });
});

/**
 * The gate #1228 is about: this PR measured against its OWN BASE.
 *
 * The describe above compares the committed spec with the spec generated from
 * the same tree, which is a drift check. Breakage is a change BETWEEN commits,
 * so the baseline has to come from a different commit — the PR's base, the
 * same anchor `rendered-coverage-floor` and the selector-teeth job already use.
 *
 * ## Where the baseline comes from, in order
 *
 * 1. `OPENAPI_BASE_SPEC` — a path CI materialises before the suite runs. CI
 *    does the fetching because the `test` job checks out at depth 1 and its
 *    base fetch is `--filter=blob:none`: that supplies the base's TREES, which
 *    is all `git ls-tree` ratchets need, and NOT its blobs, which reading a
 *    file's content does need. Doing it in the workflow keeps that problem
 *    where tools to solve it exist, and keeps this file reading a path.
 * 2. `git show <base>:<spec>` — works locally, and in any clone that has the
 *    blob.
 *
 * ## The three absences, which are three different facts
 *
 * - **No base resolvable** — a local run with no `origin/main`. Degrade.
 * - **Base resolved, spec ABSENT from its tree** — the spec is new in this PR.
 *   Nothing to compare, and that is a real pass, not a skip.
 * - **Base resolved, spec PRESENT in its tree, content unreadable** — the
 *   unfetched-blob case. Returning quietly here would be a vacuous pass with
 *   the require-flag ON, which is the hole the flag exists to close, so it is
 *   fatal in CI.
 *
 * `blobPresentAt` is what separates the second from the third. Without it both
 * read as "no baseline", and the lenient reading silently disables the gate —
 * which is how the vacuous comparison survived in the first place.
 */
describe('the real gate: this PR against its BASE (#1228)', () => {
    const SPEC_REL = 'src/generated/openapi.json';
    const sha = baseSha();
    const fromEnv = process.env.OPENAPI_BASE_SPEC?.trim();

    let baseText: string | null = null;
    let origin = 'none';
    let existedAtBase: boolean | null = null;
    let haveCommit = false;

    if (fromEnv && fs.existsSync(fromEnv)) {
        baseText = fs.readFileSync(fromEnv, 'utf-8');
        origin = `OPENAPI_BASE_SPEC=${fromEnv}`;
        existedAtBase = true;
    } else if (sha) {
        // The commit FIRST. `blobPresentAt` cannot tell "not in that tree"
        // from "no such commit here", and conflating them is a vacuous pass.
        haveCommit = commitPresent(sha);
        existedAtBase = haveCommit ? blobPresentAt(sha, SPEC_REL) : null;
        baseText = haveCommit ? readFileAtSha(sha, SPEC_REL) : null;
        origin = `git show ${sha.slice(0, 9)}:${SPEC_REL}`;
    }

    const generatedDoc = JSON.parse(serializeDoc(buildOpenApiDoc({ verbose: false })));

    it('execution status: says out loud whether the gate actually ran', () => {
        // Modelled on `rls-coverage`'s always-running status test: a gate that
        // did not run must not be indistinguishable from one that passed.
        if (baseText) {
            expect(baseText.length).toBeGreaterThan(1000);
            return;
        }

        const detail =
            sha === null
                ? 'no base commit: RATCHET_BASE_SHA is unset and `git merge-base origin/main HEAD` failed'
                : !haveCommit
                  ? `base ${sha.slice(0, 9)} is NOT IN THIS CLONE (git cat-file says no such commit) — ` +
                    'the gate did NOT run. A bogus or unfetched sha lands here.'
                  : existedAtBase
                    ? `base ${sha.slice(0, 9)} HAS ${SPEC_REL} in its tree but the blob is unreadable — ` +
                      'this clone fetched trees only (--filter=blob:none). The gate did NOT run.'
                    : `base ${sha.slice(0, 9)} has no ${SPEC_REL} — the spec is NEW in this PR, so there ` +
                      'is no prior contract to break.';

        // Exactly ONE absence is a real pass: the commit is readable and the
        // spec genuinely was not in it. Everything else is "could not look".
        if (haveCommit && existedAtBase === false) {
            console.warn(`[breaking-change gate] ${detail}`);
            return;
        }
        if (requireBase()) {
            throw new Error(
                `${detail}\n  CI sets OPENAPI_BASE_SPEC (preferred) or RATCHET_BASE_SHA with the ` +
                    `base commit's blobs present. Fix the workflow rather than relaxing this.`,
            );
        }
        console.warn(`[breaking-change gate] ${detail} (source: ${origin})`);
    });

    it('introduces no breaking change against the BASE contract', () => {
        if (!baseText) return; // reported by the status test above
        const found = findBreakingChanges(JSON.parse(baseText), generatedDoc);
        // Minus what the owner has authorised for THIS contract version.
        // Before #1463 this asserted `[]` unconditionally, so a deliberate
        // breaking change had two routes through the gate — edit this line, or
        // route around it — and both are how a safety gate stops meaning
        // anything. See `acknowledged-breaking-changes.ts` for the lifecycle;
        // the short version is that an entry expires at the next version bump,
        // so the list cannot accumulate.
        const unexpected = unacknowledged(found);
        expect({ breaking: unexpected, base: origin }).toEqual({ breaking: [], base: origin });
    });

    it('control: the base and the generated doc are both real, populated specs', () => {
        if (!baseText) return;
        const base = JSON.parse(baseText);
        // Without this, "no breaking changes" is satisfied by comparing two
        // empty objects — and an empty baseline is exactly what a failed fetch
        // that wrote a 0-byte file would produce.
        expect(Object.keys(base.paths ?? {}).length).toBeGreaterThan(100);
        expect(Object.keys(base.components?.schemas ?? {}).length).toBeGreaterThan(100);
        expect(Object.keys(generatedDoc.paths ?? {}).length).toBeGreaterThan(100);
    });

    it('MUTATION PROOF: a removed property is caught against the BASE too', () => {
        if (!baseText) return;
        // The classifier is proven on synthetic pairs above; this proves the
        // WIRING — that the base baseline is actually being compared, rather
        // than the gate holding the generated doc against itself again.
        const base = JSON.parse(baseText);
        const victim = Object.keys(base.components.schemas).find((n) => {
            const props = base.components.schemas[n]?.properties;
            return props && Object.keys(props).length > 1;
        });
        expect(victim).toBeDefined();

        const mutated = JSON.parse(JSON.stringify(generatedDoc));
        const prop = Object.keys(mutated.components.schemas[victim as string].properties)[0];
        delete mutated.components.schemas[victim as string].properties[prop];

        const found = findBreakingChanges(base, mutated);
        expect(found.length).toBeGreaterThan(0);
        expect(JSON.stringify(found)).toContain(prop);
    });
});

describe('a path repointed at a smaller schema is breaking (#1463)', () => {
    /**
     * #1390's shape, as a fixture, because the real evidence lives in git
     * history and a guard cannot depend on that staying reachable.
     *
     * `GET /p` 200 points at an envelope whose `rows` items are `Big`; after,
     * they are `Small`. No COMPONENT changes — both schemas exist, untouched —
     * so the component walk finds nothing, which is exactly how the real one
     * passed the gate while bumping `API_CONTRACT_VERSION` 1 -> 2.
     *
     * Nested inside `anyOf` deliberately: that is where #1390's ref actually
     * sat, and an earlier version of the fix counted tree depth rather than
     * ref hops, so a ref that deep was never resolved.
     */
    const Big = {
        type: 'object',
        properties: { id: { type: 'string' }, note: { type: 'string' }, extra: { type: 'string' } },
    };
    const Small = { type: 'object', properties: { id: { type: 'string' } } };
    const Clone = {
        type: 'object',
        properties: { id: { type: 'string' }, note: { type: 'string' }, extra: { type: 'string' } },
    };

    const doc = (rowRef: string) => ({
        paths: {
            '/p': {
                get: {
                    responses: {
                        '200': {
                            content: {
                                'application/json': {
                                    schema: {
                                        anyOf: [
                                            {
                                                type: 'object',
                                                properties: {
                                                    rows: {
                                                        type: 'array',
                                                        items: { $ref: `#/components/schemas/${rowRef}` },
                                                    },
                                                },
                                            },
                                        ],
                                    },
                                },
                            },
                        },
                    },
                },
            },
        },
        components: { schemas: { Big, Small, Clone } },
    });

    it('reports the properties a client LOSES, not merely that a pointer moved', () => {
        const found = findBreakingChanges(doc('Big') as never, doc('Small') as never);
        const lost = found.filter((f) => f.kind === 'property-removed').map((f) => f.property);
        expect(found.length).toBeGreaterThan(0);
        expect(lost.join(' ')).toContain('note');
        expect(lost.join(' ')).toContain('extra');
    });

    it('control: no COMPONENT changed, so the old component-only walk saw nothing', () => {
        // The whole reason this class was invisible. If this ever fails, the
        // fixture has started changing a component and stops reproducing
        // #1390's shape.
        const before = doc('Big') as never as Record<string, unknown>;
        const after = doc('Small') as never as Record<string, unknown>;
        const schemasOnly = (d: Record<string, unknown>) => ({ components: (d as { components: unknown }).components });
        expect(findBreakingChanges(schemasOnly(before) as never, schemasOnly(after) as never)).toEqual([]);
    });

    it('a rename to an IDENTICAL schema is NOT breaking', () => {
        // The cry-wolf guard. Resolving both sides is what makes this quiet;
        // comparing `$ref` STRINGS would report every refactor and the gate
        // would be routed around — failure mode 2 in this file's docblock.
        expect(findBreakingChanges(doc('Big') as never, doc('Clone') as never)).toEqual([]);
    });

    it('a request body gaining a required field is breaking; a response gaining one is not', () => {
        // The asymmetry `requestReachableSchemas` already encodes, now applied
        // at the path level: a newly required property breaks a SENDER, never
        // a reader.
        const withBody = (required: string[]) => ({
            paths: {
                '/q': {
                    post: {
                        requestBody: {
                            content: {
                                'application/json': {
                                    schema: { type: 'object', properties: { a: { type: 'string' } }, required },
                                },
                            },
                        },
                        responses: {
                            '200': {
                                content: {
                                    'application/json': {
                                        schema: { type: 'object', properties: { a: { type: 'string' } }, required },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            components: { schemas: {} },
        });
        const found = findBreakingChanges(withBody([]) as never, withBody(['a']) as never);
        const kinds = found.map((f) => f.kind);
        expect(kinds).toContain('property-now-required');
        // Once, for the request — not twice with the response counted too.
        expect(kinds.filter((k) => k === 'property-now-required')).toHaveLength(1);
    });
});

describe('the acknowledgement list stays honest (#1463)', () => {
    it('every entry is scoped to the CURRENT contract version', () => {
        // The garbage collector. An entry is honoured only while
        // `API_CONTRACT_VERSION` equals its `contractVersion`, so the next bump
        // invalidates the previous window and this assertion refuses to let it
        // be bumped again until the stale entries are cleared. Without it the
        // list becomes a permanent exemption file, which is the failure mode of
        // every allowlist that outlives what it allowed.
        const stale = ACKNOWLEDGED_BREAKING_CHANGES.filter(
            (e) => e.contractVersion !== API_CONTRACT_VERSION,
        );
        if (stale.length > 0) {
            throw new Error(
                `${stale.length} acknowledgement(s) name a contract version other than ` +
                    `the current ${API_CONTRACT_VERSION}:\n` +
                    stale
                        .map((e) => `  ${e.kind} ${e.schema} (v${e.contractVersion}, PR #${e.pr})`)
                        .join('\n') +
                    `\n\nThe break they authorised is in the base by now, so nothing detects ` +
                    `it and the entry does nothing. Delete them.`,
            );
        }
        expect(stale).toEqual([]);
    });

    it('every entry carries a PR, a date and a reason', () => {
        // A bare {kind, schema} would make this a place to PUT things. The
        // point is that it is a place to JUSTIFY them, reviewable in a diff —
        // which an edited assertion is not.
        const thin = ACKNOWLEDGED_BREAKING_CHANGES.filter(
            (e) => !e.pr || !/^\d{4}-\d{2}-\d{2}$/.test(e.date ?? '') || (e.why ?? '').trim().length < 20,
        );
        expect(thin).toEqual([]);
    });

    it('control: the matcher actually matches, and the version scoping actually bites', () => {
        // Without this the two assertions above pass against an empty list for
        // the wrong reason — a matcher that never matches is indistinguishable
        // from a list with nothing in it.
        const finding = { kind: 'enum-narrowed', schema: 'X', property: 'y' };
        const entry = {
            kind: 'enum-narrowed',
            schema: 'X',
            contractVersion: API_CONTRACT_VERSION,
            pr: 1,
            date: '2026-10-09',
            why: 'a reason long enough to pass the thinness check above',
        };
        const { acknowledges } = require('./acknowledged-breaking-changes');
        expect(acknowledges(entry, finding)).toBe(true);
        expect(acknowledges({ ...entry, contractVersion: API_CONTRACT_VERSION + 1 }, finding)).toBe(false);
        expect(acknowledges({ ...entry, property: 'other' }, finding)).toBe(false);
        expect(acknowledges({ ...entry, schema: 'Other' }, finding)).toBe(false);
    });
});
