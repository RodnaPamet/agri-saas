/**
 * DEPTH calibration for the breaking-change classifier (#1214).
 *
 * The sibling file `openapi-breaking-change.test.ts` calibrates the CLASSES.
 * This one calibrates the classifier's FIELD OF VIEW, because that is what was
 * broken: `findBreakingChanges` compared exactly `schema.properties[prop]` and
 * nothing below it, so 293 of 1575 described property sites were outside the
 * gate and NOTHING SAID SO. Deleting `CurrentUser.user.role` reported clean.
 *
 * The old proof could not have caught that. It picked its victim with
 * `Object.keys(props)[0]` — a TOP-LEVEL key by construction — so the healthy
 * world and the broken world produced the same output. A probe with no
 * discriminating power. Every proof below therefore does two things the old one
 * did not:
 *
 *   1. names its victim's DEPTH and asserts it, so the proof cannot drift back
 *      to a top-level key without reddening;
 *   2. sweeps the DERIVED population — every site the committed spec actually
 *      has below depth 0 — rather than one hand-picked example, so the
 *      denominator is printed and a narrowing of the walk fails loudly instead
 *      of shrinking the gate's view quietly.
 *
 * Both directions are measured. Under-reporting was the bug; OVER-reporting is
 * the failure that gets a merge gate switched off, so the silent cases carry
 * the same exhaustive sweep as the loud ones, plus a mutation proof that the
 * sweep machinery can still fire at all — an assertion of emptiness over an
 * empty selection is a pass about nothing.
 */
import * as fs from 'fs';
import * as path from 'path';
import { collectComparedPaths, findBreakingChanges } from '../../scripts/openapi-breaking';

/** A JSON-schema node as read off disk. Leaves stay `unknown` and get narrowed. */
type Node = Record<string, unknown>;

const COMMITTED = path.resolve(__dirname, '../../src/generated/openapi.json');
const spec = JSON.parse(fs.readFileSync(COMMITTED, 'utf-8')) as Node;
const schemas = ((spec.components as Node).schemas ?? {}) as Record<string, Node>;

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const asNode = (value: unknown): Node | null =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Node) : null;

const asArray = (value: unknown): unknown[] | null => (Array.isArray(value) ? value : null);

/** The `properties` map, or an empty one. */
const propsOf = (node: Node): Node => asNode(node.properties) ?? {};

/**
 * The `properties` map, or a THROW. Used on the mutation paths: a chain that
 * stopped resolving would otherwise make every "stays silent" assertion pass
 * for the wrong reason.
 */
function requireProps(node: Node): Node {
    const p = asNode(node.properties);
    if (!p) throw new Error('expected a `properties` map at this node');
    return p;
}

/** Follow a chain of object keys / array indices, throwing rather than drifting. */
function at(root: unknown, chain: readonly string[]): Node {
    let current: unknown = root;
    for (const segment of chain) {
        if (Array.isArray(current)) current = current[Number(segment)];
        else {
            const node = asNode(current);
            if (!node) throw new Error(`chain broke before "${segment}" in ${chain.join('/')}`);
            current = node[segment];
        }
    }
    const landed = asNode(current);
    if (!landed) throw new Error(`chain ${chain.join('/')} did not land on an object`);
    return landed;
}

const COMPOSITION_KEYS = ['allOf', 'anyOf', 'oneOf'] as const;

/**
 * Compare ONE schema in isolation. Sound because a `$ref` is never followed, so
 * a mutation inside schema X can only ever be reported against X — and it makes
 * a 293-site sweep cost milliseconds instead of minutes.
 */
function compareSchema(name: string, previous: Node, next: Node) {
    return findBreakingChanges(
        { components: { schemas: { [name]: previous } } },
        { components: { schemas: { [name]: next } } },
    );
}

const signature = (c: { kind: string; schema: string; property?: string }) =>
    `${c.kind}:${c.schema}.${c.property ?? ''}`;

// ─────────────────────────────────────────────────────────────────────────────
// The `$ref` decision, and the measurement it rests on
// ─────────────────────────────────────────────────────────────────────────────
describe('the $ref decision — OPAQUE, and the measurement that justifies it', () => {
    function everyRef(): string[] {
        const out: string[] = [];
        const walk = (node: unknown): void => {
            if (Array.isArray(node)) {
                node.forEach(walk);
                return;
            }
            const obj = asNode(node);
            if (!obj) return;
            for (const [key, value] of Object.entries(obj)) {
                if (key === '$ref' && typeof value === 'string') out.push(value);
                else walk(value);
            }
        };
        walk(schemas);
        return out;
    }

    it('every $ref resolves to a NAMED schema — which is why not following one loses nothing', () => {
        // The load-bearing fact. Because each target is itself a member of
        // components.schemas, the outer loop already compares it on its own, so
        // a change to a $ref target IS reported, under the target's own name.
        // If a $ref ever points somewhere else — a path item, an external file,
        // a nested anchor — the opaque treatment starts hiding real breaks, and
        // this assertion is the thing that says so.
        const refs = everyRef();
        const named = new Set(Object.keys(schemas));
        const prefix = '#/components/schemas/';
        const unresolved = [...new Set(refs)].filter(
            (ref) => !ref.startsWith(prefix) || !named.has(ref.slice(prefix.length)),
        );
        console.log(
            `[#1214] $ref sites: ${refs.length} (${new Set(refs).size} distinct), unresolved: ${unresolved.length}`,
        );
        // `refSites` is here so a spec that lost every $ref cannot pass this as
        // "nothing unresolved".
        expect({ refSites: refs.length > 0, unresolved }).toEqual({ refSites: true, unresolved: [] });
    });

    it('reports a change to a $ref TARGET once, under the target — not once per referencing site', () => {
        // The over-reporting this decision buys out of: resolving would turn one
        // removed field into one finding per referencing path and train people
        // to skim the report.
        const serialised = JSON.stringify(schemas);
        const target = Object.keys(schemas).find(
            (name) =>
                serialised.split(`"#/components/schemas/${name}"`).length - 1 >= 2 &&
                Object.keys(propsOf(schemas[name])).length > 0,
        );
        expect(target).toBeDefined();

        const mutated = clone(spec);
        const schema = at(mutated, ['components', 'schemas', target as string]);
        const victim = Object.keys(requireProps(schema))[0];
        delete requireProps(schema)[victim];
        const required = asArray(schema.required);
        if (required) schema.required = required.filter((r) => r !== victim);

        expect(findBreakingChanges(spec, mutated)).toEqual([
            {
                kind: 'property-removed',
                schema: target,
                property: victim,
                detail: expect.stringContaining('was removed'),
            },
        ]);
    });

    it('a REPOINTED $ref is reported — the one class an opaque treatment would otherwise miss', () => {
        const before = {
            components: { schemas: { A: { type: 'object', properties: { x: { $ref: '#/components/schemas/B' } } } } },
        };
        const after = {
            components: { schemas: { A: { type: 'object', properties: { x: { $ref: '#/components/schemas/C' } } } } },
        };
        const found = findBreakingChanges(before, after);
        expect(found).toHaveLength(1);
        expect(found[0].kind).toBe('ref-retargeted');
        expect(found[0].property).toBe('x');
    });

    it('an inline object EXTRACTED to a $ref stays SILENT — #1214 proposed exactly that refactor', () => {
        // The shape is unchanged; only where it is written moved. A gate that
        // reports twenty removed properties here is a gate someone disables.
        const inline = { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } };
        const before = { components: { schemas: { Outer: { type: 'object', properties: { nested: inline } } } } };
        const after = {
            components: {
                schemas: {
                    Outer: { type: 'object', properties: { nested: { $ref: '#/components/schemas/Nested' } } },
                    Nested: inline,
                },
            },
        };
        expect(findBreakingChanges(before, after)).toEqual([]);
        // The REVERSE direction is not symmetric, deliberately: inlining the
        // ref and dropping the now-unused component deletes a NAMED schema,
        // which a generated client has a type for. That is reported — once, as
        // the schema removal it is, and NOT as two removed properties.
        expect(findBreakingChanges(after, before)).toEqual([
            { kind: 'schema-removed', schema: 'Nested', detail: expect.stringContaining('no longer exists') },
        ]);
    });

    it('the real spec, extracted the way #1214 suggested, reports nothing', () => {
        const mutated = clone(spec);
        const target = at(mutated, ['components', 'schemas']);
        target.CurrentUserUser = clone(at(target, ['CurrentUser', 'properties', 'user']));
        requireProps(at(target, ['CurrentUser'])).user = { $ref: '#/components/schemas/CurrentUserUser' };
        expect(findBreakingChanges(spec, mutated)).toEqual([]);
    });

    it('TERMINATES on a self-referential document — executed, not asserted about', () => {
        // Not reachable from a parsed JSON file, which is a tree. It IS
        // reachable from an in-memory document, and "the gate hung" is a worse
        // failure than "the gate stopped early", so the ancestor guard is
        // exercised rather than merely present in source.
        const previous: Node = { type: 'object', properties: {} };
        requireProps(previous).self = previous;
        requireProps(previous).leaf = { type: 'string' };
        const next: Node = { type: 'object', properties: {} };
        requireProps(next).self = next;
        // `leaf` is GONE — the walk must still reach it before it stops.
        expect(
            findBreakingChanges(
                { components: { schemas: { Recursive: previous } } },
                { components: { schemas: { Recursive: next } } },
            ),
        ).toEqual([
            {
                kind: 'property-removed',
                schema: 'Recursive',
                property: 'leaf',
                detail: expect.stringContaining('was removed'),
            },
        ]);
        // And the path collector, which recurses over the same shape.
        expect(collectComparedPaths({ components: { schemas: { Recursive: previous } } }).length).toBeGreaterThan(0);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The denominator — what the gate can SEE
// ─────────────────────────────────────────────────────────────────────────────
describe('what the gate can SEE — and the number printed next to it', () => {
    /** Depth-0 enumeration: exactly what the classifier compared before #1214. */
    function depth0Paths(): Set<string> {
        const out = new Set<string>();
        for (const [name, schema] of Object.entries(schemas)) {
            for (const prop of Object.keys(propsOf(schema))) out.add(`${name}.${prop}`);
        }
        return out;
    }

    /**
     * An INDEPENDENTLY written census. The TRAVERSAL shares no code with
     * `collectComparedPaths` — that is where a narrowing would hide, so that is
     * where the independence has to be. The path SYNTAX is the module's
     * documented one (`[`, `{` and `/` self-delimit; a plain name takes a dot),
     * restated in one line rather than imported, because two walks disagreeing
     * only about punctuation would report phantom gaps and teach nobody
     * anything.
     */
    function census(): Set<string> {
        const out = new Set<string>();
        const join = (prefix: string, segment: string) =>
            prefix === '' ? segment : /^[[{/]/.test(segment) ? `${prefix}${segment}` : `${prefix}.${segment}`;

        const walk = (value: unknown, name: string, where: string, seen: Set<Node>): void => {
            const node = asNode(value);
            if (!node || seen.has(node) || typeof node.$ref === 'string') return;
            const inner = new Set(seen).add(node);

            for (const [prop, child] of Object.entries(propsOf(node))) {
                out.add(`${name}.${join(where, prop)}`);
                walk(child, name, join(where, prop), inner);
            }
            for (const key of COMPOSITION_KEYS) {
                asArray(node[key])?.forEach((member, i) => walk(member, name, join(where, `/${key}[${i}]`), inner));
            }
            if (node.items !== undefined) walk(node.items, name, join(where, '[]'), inner);
            asArray(node.prefixItems)?.forEach((member, i) => walk(member, name, join(where, `[${i}]`), inner));
            if (node.additionalProperties !== undefined) {
                walk(node.additionalProperties, name, join(where, '{}'), inner);
            }
        };
        for (const [name, schema] of Object.entries(schemas)) walk(schema, name, '', new Set());
        return out;
    }

    it('compares every path an independent census of the spec finds', () => {
        const compared = new Set(collectComparedPaths(spec));
        const expected = census();
        const before = depth0Paths();
        const missing = [...expected].filter((p) => !compared.has(p));

        console.log(
            `[#1214] schemas ${Object.keys(schemas).length} | BEFORE (depth-0 only) ${before.size} | ` +
                `AFTER (walked) ${compared.size} | newly visible ${compared.size - before.size} | ` +
                `independent census ${expected.size}`,
        );
        // FLOORS FIRST — #3443. `selector-teeth` reported `census()`, its inner
        // `walk()` and `depth0Paths()` as SURVIVED, and all three for one
        // reason: this assertion is about what is MISSING, and an empty census
        // is missing nothing. Gut `census` to `new Set()` and `missing` is
        // `[]`, which is exactly what a perfectly covered spec looks like.
        //
        // These are the measured figures, and they are floors rather than
        // equalities so the spec can grow: 658 schemas, 3219 depth-0 paths,
        // 4207 walked. The DELTA is the #1214 premise itself — walking has to
        // see strictly more than the depth-0 view it replaced — so asserting
        // it here is a statement about the subject, not a restatement of the
        // reading.
        expect(expected.size).toBeGreaterThan(3000);
        expect(before.size).toBeGreaterThan(2000);
        expect(compared.size).toBeGreaterThan(before.size);
        expect({ missing: missing.slice(0, 20), count: missing.length }).toEqual({ missing: [], count: 0 });
    });

    it('sees strictly MORE than the depth-0 view it replaced — the #1214 delta, derived not hardcoded', () => {
        const compared = new Set(collectComparedPaths(spec));
        const before = depth0Paths();
        // Every depth-0 path is still compared — no regression in what worked …
        expect([...before].filter((p) => !compared.has(p))).toEqual([]);
        // … and there is a real nested population on top of it. A spec with no
        // nested objects would make the sweeps below vacuous, so the population
        // is asserted rather than assumed.
        expect(compared.size).toBeGreaterThan(before.size);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The nested mutation proof — a victim chosen for its depth, on purpose
// ─────────────────────────────────────────────────────────────────────────────
describe('MUTATION PROOF at DEPTH — the measured victim from #1214', () => {
    const SCHEMA = 'CurrentUser';
    const PARENT = 'user';
    const VICTIM = 'role';

    it('the victim is genuinely NESTED — the assertion the old proof was missing', () => {
        // The old proof took `Object.keys(props)[0]`, top-level by
        // construction, so it passed in both the healthy and the broken world.
        // This pins the victim's depth so the proof cannot drift back.
        expect(Object.keys(propsOf(schemas[SCHEMA]))).toContain(PARENT);
        expect(Object.keys(propsOf(schemas[SCHEMA]))).not.toContain(VICTIM);
        expect(Object.keys(propsOf(at(schemas[SCHEMA], ['properties', PARENT])))).toContain(VICTIM);
    });

    it('CONTROL A — a DEPTH-0 removal is still reported, exactly once (the positive control)', () => {
        const mutated = clone(spec);
        delete requireProps(at(mutated, ['components', 'schemas', SCHEMA])).tenant;
        expect(findBreakingChanges(spec, mutated).map(signature)).toEqual([`property-removed:${SCHEMA}.tenant`]);
    });

    it('CONTROL B — a DEPTH-1 removal (CurrentUser.user.role) is reported; it used to be silent', () => {
        const mutated = clone(spec);
        const parent = at(mutated, ['components', 'schemas', SCHEMA, 'properties', PARENT]);
        delete requireProps(parent)[VICTIM];
        parent.required = (asArray(parent.required) ?? []).filter((r) => r !== VICTIM);
        expect(findBreakingChanges(spec, mutated).map(signature)).toEqual([
            `property-removed:${SCHEMA}.${PARENT}.${VICTIM}`,
        ]);
    });

    it('CONTROL C — a DEPTH-1 narrowing (role: string -> number) is reported; it used to be silent', () => {
        const mutated = clone(spec);
        requireProps(at(mutated, ['components', 'schemas', SCHEMA, 'properties', PARENT]))[VICTIM] = {
            type: 'number',
        };
        expect(findBreakingChanges(spec, mutated).map(signature)).toEqual([
            `type-changed:${SCHEMA}.${PARENT}.${VICTIM}`,
        ]);
    });

    it('a DEPTH-1 property becoming required is reported, with its path', () => {
        // The victim moved from `CurrentUser.user` to `ParcelSplitRequest.line`
        // when the classifier learned to tell a REQUEST schema from a RESPONSE
        // one. `CurrentUser` is response-only, and a response gaining a
        // required property is ADDITIVE — the server promises more and every
        // existing client keeps working — so it is correctly silent now.
        //
        // This case is about DEPTH, not about which schema carries it, so it
        // needs a victim a client can actually SEND. `ParcelSplitRequest` is
        // reachable from a `requestBody`, and `line` is a nested object, so the
        // depth property this proof exists for is unchanged. Controls A-C above
        // stay on `CurrentUser` deliberately: removal and type-change break a
        // RESPONSE too, so they keep depth covered on that side as well.
        const SENDABLE = 'ParcelSplitRequest';
        const SENDABLE_PARENT = 'line';
        expect(Object.keys(propsOf(schemas[SENDABLE]))).toContain(SENDABLE_PARENT);
        // ...and the victim is genuinely nested, not top-level by accident.
        expect(Object.keys(propsOf(schemas[SENDABLE]))).not.toContain('nickname');

        const mutated = clone(spec);
        const parent = at(mutated, ['components', 'schemas', SENDABLE, 'properties', SENDABLE_PARENT]);
        requireProps(parent).nickname = { type: 'string' };
        parent.required = [...(asArray(parent.required) ?? []), 'nickname'];
        expect(findBreakingChanges(spec, mutated).map(signature)).toEqual([
            `property-now-required:${SENDABLE}.${SENDABLE_PARENT}.nickname`,
        ]);
    });

    it('deleting a nested OBJECT reports ONE finding, not one per field it contained', () => {
        // Volume matters as much as the verdict: `tenant` holds three
        // properties, and three extra findings for one deletion is the start of
        // a report nobody reads.
        expect(Object.keys(propsOf(at(schemas[SCHEMA], ['properties', 'tenant']))).length).toBeGreaterThan(1);
        const mutated = clone(spec);
        delete requireProps(at(mutated, ['components', 'schemas', SCHEMA])).tenant;
        expect(findBreakingChanges(spec, mutated)).toHaveLength(1);
    });

    it('a nested WIDENING is SEEN at depth 1 — the #1190 case, with its verdict corrected', () => {
        // ## This test was VACUOUS, and #3437 is what exposed it
        //
        // It widened `role` to `['string','null']` and asserted silence. But
        // `CurrentUser.user.role` is ALREADY `['string','null']` in the
        // committed spec, so the "mutation" set a field to the value it had,
        // `findBreakingChanges` compared two identical documents, and `[]` was
        // the only possible answer. It had been green on an empty diff.
        //
        // So the PRECONDITION is asserted first now. That is the whole lesson:
        // a mutation test whose mutation is a no-op cannot fail, and nothing
        // about its name or its assertion says so.
        const NON_NULLABLE = 'id';
        const before = requireProps(
            at(spec, ['components', 'schemas', SCHEMA, 'properties', PARENT]),
        )[NON_NULLABLE];
        expect(asNode(before)?.type).toBe('string');

        const mutated = clone(spec);
        requireProps(at(mutated, ['components', 'schemas', SCHEMA, 'properties', PARENT]))[
            NON_NULLABLE
        ] = { type: ['string', 'null'] };

        // #1190's point was DEPTH: the gate must be able to SEE a field one
        // level down rather than be blind to it. It still is — and the verdict
        // has changed, because `CurrentUser` is reachable from a `responses`
        // node and a server that may now answer `null` breaks every client
        // decoding a string (#3437). Silence here would be the old blindness
        // wearing a direction argument.
        const found = findBreakingChanges(spec, mutated);
        expect(found.map((f) => f.kind)).toEqual(['nullable-widened']);
        expect(found[0].property).toContain(NON_NULLABLE);
    });
});

// ─────────────────────────────────────────────────────────────────────────────
// The sweep — every site below depth 0 in the real spec, both directions
// ─────────────────────────────────────────────────────────────────────────────
describe('SWEEP over every site the committed spec has BELOW depth 0', () => {
    /**
     * Each site the depth-0 classifier could not reach, as (schema, chain to the
     * parent node, property name): every property whose parent is not the
     * schema root — nested objects, array element schemas, free-form map
     * values, and the properties inside a composition member
     * (`AssetDetail/allOf[1].parcels`), which `schema.properties` never reached
     * either.
     *
     * DERIVED from the spec, so it grows with the API instead of going stale as
     * a hardcoded list would.
     */
    type Site = { schema: string; chain: string[]; prop: string };

    const sites: Site[] = (() => {
        const out: Site[] = [];
        const walk = (value: unknown, schema: string, chain: string[], seen: Set<Node>): void => {
            const node = asNode(value);
            if (!node || seen.has(node) || typeof node.$ref === 'string') return;
            const inner = new Set(seen).add(node);

            for (const [prop, child] of Object.entries(propsOf(node))) {
                if (chain.length > 0) out.push({ schema, chain, prop });
                walk(child, schema, [...chain, 'properties', prop], inner);
            }
            for (const key of COMPOSITION_KEYS) {
                asArray(node[key])?.forEach((member, i) => walk(member, schema, [...chain, key, String(i)], inner));
            }
            if (node.items !== undefined) walk(node.items, schema, [...chain, 'items'], inner);
            if (node.additionalProperties !== undefined) {
                walk(node.additionalProperties, schema, [...chain, 'additionalProperties'], inner);
            }
        };
        for (const [name, schema] of Object.entries(schemas)) walk(schema, name, [], new Set());
        return out;
    })();

    const label = (site: Site) => `${site.schema}.${site.chain.join('/')}.${site.prop}`;
    const nodeAt = (site: Site) => at(schemas[site.schema], site.chain);

    /** Mutate one site on a private copy of its schema, then classify. */
    function atSite(site: Site, mutate: (parent: Node, prop: string) => void) {
        const next = clone(schemas[site.schema]);
        mutate(at(next, site.chain), site.prop);
        return compareSchema(site.schema, schemas[site.schema], next);
    }

    it('the population is non-empty, and equals the newly-visible count — say the number', () => {
        const compared = collectComparedPaths(spec).length;
        let depth0 = 0;
        for (const schema of Object.values(schemas)) depth0 += Object.keys(propsOf(schema)).length;
        console.log(
            `[#1214] sweep population: ${sites.length} sites across ` +
                `${new Set(sites.map((s) => s.schema)).size} schemas; ` +
                `walked ${compared} - depth-0 ${depth0} = ${compared - depth0}`,
        );
        // An empty selection is a PASS for every specificity assertion below, so
        // the population is asserted first — and against the walk's own
        // arithmetic rather than a constant that would rot.
        expect(sites.length).toBeGreaterThan(100);
        expect(sites.length).toBe(compared - depth0);
    });

    it('SENSITIVITY: removing ANY property below depth 0 is reported — all of them', () => {
        const missed = sites.filter(
            (site) =>
                atSite(site, (parent, prop) => {
                    delete requireProps(parent)[prop];
                    const required = asArray(parent.required);
                    if (required) parent.required = required.filter((r) => r !== prop);
                }).length === 0,
        );
        expect({ missed: missed.slice(0, 10).map(label), count: missed.length }).toEqual({ missed: [], count: 0 });
    });

    /**
     * WIDENING is reported HERE, and the reason is the harness — #3437.
     *
     * This was one case asserting that widening any nested type stays silent,
     * "zero false positives", and it was right while widening was universally
     * additive. It is not: a server that accepts more cannot break a caller,
     * while a server that may now answer `null` breaks every client decoding a
     * number. #3293 made exactly that change and the gate reported nothing.
     *
     * `compareSchema` above hands the classifier a BARE SCHEMA MAP — no
     * `paths`, by design, because this sweep is about DEPTH and building 988
     * full-spec comparisons would measure something else. A document with no
     * paths says nothing about who produces what, and this gate fails toward
     * REPORTING on that input, exactly as `property-now-required` already does
     * (`openapi-breaking-change.test.ts` → "ABSENCE OF INFORMATION IS NOT
     * PERMISSION"). So every site here is treated as both sent and read.
     *
     * **The direction split is therefore NOT calibrated in this file** — it is
     * calibrated against real `paths` in `openapi-breaking-change.test.ts`
     * ("not breaking on a REQUEST", "IS breaking on a RESPONSE"). What this
     * file adds is that the rule reaches every DEPTH, which is the axis #1214
     * was about and the axis nothing else covers.
     */
    const widenAt = (site: Site) =>
        atSite(site, (parent, prop) => {
            const target = asNode(requireProps(parent)[prop]);
            if (!target) return;
            const type = target.type;
            if (typeof type === 'string') target.type = [type, 'null'];
            else if (Array.isArray(type) && !type.includes('null')) target.type = [...type, 'null'];
        });

    /**
     * The whole widening sweep, once — and ONE selector rather than four.
     *
     * `widenable`, `sweep` and a memo wrapper were separate module-level
     * helpers. `selector-teeth` audits each at roughly one jest invocation,
     * and the shard carrying this file hit its `timeout-minutes: 30` three
     * times while the partition was by file count. **#3451 fixed that end** —
     * shards are packed to a budget in SELECTORS now, so a file this dense
     * gets a shard to itself — and the fold stands on its own merits anyway:
     * four helpers for two assertions is more surface than the work needs,
     * and every one of them costs the audit an invocation.
     *
     * A site whose target is a `$ref`, has no `type`, or already admits `null`
     * is a NO-OP under the mutation — 175 of 988, measured — and a no-op is
     * silent, which no count can tell from a rule that stopped working. They
     * are tallied as `inert` and asserted to produce NOTHING, which keeps the
     * rule about the TRANSITION rather than about nullability. (That control
     * existed as its own `it` and my previous fold silently swallowed it; it
     * is back, inside the one traversal.)
     */
    let swept: { missed: string[]; noisy: string[]; widenable: number; inert: number } | null = null;
    const widenings = () => {
        if (swept) return swept;
        const missed: string[] = [];
        const noisy: string[] = [];
        let widenable = 0;
        let inert = 0;
        for (const site of sites) {
            const type = asNode(requireProps(nodeAt(site))[site.prop])?.type;
            const canWiden =
                typeof type === 'string'
                    ? type !== 'null'
                    : Array.isArray(type)
                      ? !type.includes('null')
                      : false;
            const found = widenAt(site);
            if (!canWiden) {
                inert++;
                for (const f of found) noisy.push(`inert:${f.kind}:${label(site)}`);
                continue;
            }
            widenable++;
            if (found.every((f) => f.kind !== 'nullable-widened')) missed.push(label(site));
            for (const f of found) {
                if (f.kind !== 'nullable-widened') noisy.push(`${f.kind}:${label(site)}`);
            }
        }
        swept = { missed, noisy, widenable, inert };
        return swept;
    };

    it('prints how many sites a widening can actually move', () => {
        const { widenable, inert } = widenings();
        console.log(
            `[#3437] widenable sites: ${widenable} of ${sites.length}`
                + ` (${inert} are refs, typeless or already nullable)`,
        );
        // Floors, because an empty selection passes every assertion below.
        expect(widenable).toBeGreaterThan(100);
        expect(inert).toBeGreaterThan(0);
        // And `label` has to SAY something — #3443 reported it SURVIVED,
        // because every assertion using it grades a COUNT, which an empty
        // label cannot change.
        const sample = label(sites[0]);
        expect(sample).toContain(sites[0].schema);
        expect(sample).toContain(sites[0].prop);
    });

    it('SENSITIVITY: widening a nested type is reported at EVERY depth', () => {
        const { missed } = widenings();
        expect({ missed: missed.slice(0, 10), count: missed.length }).toEqual({ missed: [], count: 0 });
    });

    it('SPECIFICITY: a widening reports NOTHING ELSE — no removal, no narrowing', () => {
        // The other half of what the old single case was carrying. Keeping it
        // separate from the sensitivity case means a rule that fired the right
        // kind PLUS noise fails here rather than passing both.
        const { noisy } = widenings();
        expect({ noisy: noisy.slice(0, 10), count: noisy.length }).toEqual({ noisy: [], count: 0 });
    });

    it('SPECIFICITY: adding an OPTIONAL sibling at any nested site stays silent', () => {
        const fired = sites.flatMap((site) =>
            atSite(site, (parent) => {
                requireProps(parent).zzAddedByTheSweep = { type: 'string' };
            }).map(signature),
        );
        expect({ fired: fired.slice(0, 10), count: fired.length }).toEqual({ fired: [], count: 0 });
    });

    it('SPECIFICITY: a DESCRIPTION-only change at any nested site stays silent', () => {
        const fired = sites.flatMap((site) =>
            atSite(site, (parent, prop) => {
                const target = asNode(requireProps(parent)[prop]);
                if (target) target.description = 'documented by the sweep';
            }).map(signature),
        );
        expect({ fired: fired.slice(0, 10), count: fired.length }).toEqual({ fired: [], count: 0 });
    });

    it('SPECIFICITY: WIDENING any nested enum stays silent', () => {
        const enumSites = sites.filter((site) => asArray(asNode(propsOf(nodeAt(site))[site.prop])?.enum));
        console.log(`[#1214] nested enum sites: ${enumSites.length}`);
        expect(enumSites.length).toBeGreaterThan(0);
        const fired = enumSites.flatMap((site) =>
            atSite(site, (parent, prop) => {
                const target = asNode(requireProps(parent)[prop]);
                const members = target && asArray(target.enum);
                if (target && members) target.enum = [...members, '__added_by_the_sweep__'];
            }).map(signature),
        );
        expect({ fired: fired.slice(0, 10), count: fired.length }).toEqual({ fired: [], count: 0 });
    });

    it('MUTATION PROOF of the sweep itself: a NARROWING at every typed nested site DOES fire', () => {
        // The four specificity sweeps above assert EMPTINESS, and an assertion
        // that passes over an empty selection proves nothing: a sweep whose
        // sites stopped resolving would read as four clean passes. This runs the
        // same `atSite` machinery with a mutation that MUST be reported at every
        // site carrying a concrete `type` — a derived subset, not a guess — so
        // the silence above is silence about something.
        const narrowable = sites.filter((site) => {
            const target = asNode(propsOf(nodeAt(site))[site.prop]);
            if (!target || typeof target.$ref === 'string') return false;
            return typeof target.type === 'string' || Array.isArray(target.type);
        });
        expect(narrowable.length).toBeGreaterThan(100);

        const silent = narrowable.filter(
            (site) =>
                atSite(site, (parent, prop) => {
                    // A type set disjoint from whatever was there, so every
                    // previous member is lost and `type-changed` must fire.
                    requireProps(parent)[prop] = { type: '__never__' };
                }).length === 0,
        );
        expect({ silent: silent.slice(0, 10).map(label), count: silent.length }).toEqual({ silent: [], count: 0 });
    });
});
