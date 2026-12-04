/**
 * Every capability `/api/readyz` EMITS is described in the OpenAPI document.
 *
 * ## The defect this exists to stop happening a third time
 *
 * `readyz` carries a long docblock presenting itself as the machine-readable
 * response shape — it is what an operator automating against the probe reads.
 * Measured 2026-12-04 (#3080): that block documented EIGHT capabilities while
 * the route emitted TEN. `documentStorage` and `cardHealth` had been added to
 * the response without being added to the description, and nothing noticed,
 * because a docblock is prose and no test reads prose.
 *
 * Correcting the comment fixes today and not tomorrow. So the claim moved to
 * the generated document, where it can be checked: the emitted keys are
 * DERIVED from the route source, and each must appear in the readiness
 * response schema. A new capability now fails this guard until it is
 * described, which is CLAUDE.md's "a PR that invalidates a claim updates it in
 * the same diff" made executable for this one surface.
 *
 * ## Why it reads the SPEC and not the docblock
 *
 * A docblock check would pass on a comment that mentions the key anywhere —
 * including in a sentence saying the capability was REMOVED. The spec is a
 * structure: the key is either a property of the schema or it is not. And the
 * spec is the artefact a client actually consumes, so keeping the spec honest
 * is worth more than keeping a comment honest. The docblock is still corrected
 * in the same change, for a human reading the file.
 *
 * ## The extraction, and its controls
 *
 * The emitted set is the identifier list inside the route's `capabilities: {
 * ... }` literal. That is a shorthand-property block — `satellite,` on its own
 * line — so the pattern is anchored on exactly that shape. Two things make the
 * extraction trustworthy rather than merely present: a FLOOR (an extraction
 * that matched nothing would otherwise satisfy every assertion below over an
 * empty set — the `an-empty-window-passes-a-negated-assertion` shape), and a
 * control proving the extractor can FAIL, driven by synthetic source the repo
 * does not contain.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const ROUTE_REL = 'src/app/api/readyz/route.ts';
const SPEC_REL = 'src/generated/openapi.json';

/**
 * The shorthand identifiers inside a `capabilities: { ... }` object literal.
 *
 * Exported and PURE so the controls can drive it with text the repository does
 * not contain — the `restore-drill-targets-what-exists` lesson: a predicate
 * that closes over the current tree can only be graded on the current tree.
 */
export function emittedCapabilities(source: string): string[] {
    const open = source.indexOf('capabilities: {');
    if (open === -1) return [];
    // The literal is shorthand properties only, so the first `},` at the
    // block's own indentation closes it. Taking the next `},` is enough
    // because no nested object appears inside.
    const rest = source.slice(open);
    const close = rest.indexOf('},');
    if (close === -1) return [];
    const block = rest.slice('capabilities: {'.length, close);
    return [...block.matchAll(/^\s*([A-Za-z][A-Za-z0-9]*),\s*$/gm)].map((m) => m[1]);
}

/**
 * The property names of the readiness 200's `capabilities` object.
 *
 * **It must RESOLVE A `$ref`, and that is not a detail.** A named schema —
 * `.openapi('ReadinessReport')` — is emitted into `components.schemas` and the
 * response carries `{ $ref: '#/components/schemas/ReadinessReport' }`. The
 * first version of this reader walked `responses.200.content…schema.properties`
 * directly, found nothing, and reported all ten capabilities as undescribed
 * while every one of them was in the document.
 *
 * That failure was LOUD only by luck: the keys happened to be absent in the
 * direction that throws. A reader that silently answers `[]` on the shape the
 * repo actually generates is the `the-reader-is-the-untested-instrument` class,
 * so the `$ref` path has its own control below.
 */
function documentedCapabilities(spec: unknown): string[] {
    const doc = spec as {
        paths?: Record<string, unknown>;
        components?: { schemas?: Record<string, unknown> };
    };
    const get = (doc.paths?.['/api/readyz'] as { get?: unknown } | undefined)?.get as
        | {
              responses?: Record<
                  string,
                  { content?: Record<string, { schema?: unknown }> }
              >;
          }
        | undefined;
    let schema = get?.responses?.['200']?.content?.['application/json']?.schema as
        | { $ref?: string; properties?: Record<string, { properties?: Record<string, unknown> }> }
        | undefined;

    // One hop is enough: the generator names a schema at most once here, and
    // following an unbounded chain would need cycle handling for no gain.
    const ref = schema?.$ref;
    if (ref) {
        const name = ref.split('/').pop() ?? '';
        schema = doc.components?.schemas?.[name] as typeof schema;
    }

    const caps = schema?.properties?.capabilities;
    return Object.keys(caps?.properties ?? {});
}

const SOURCE = fs.readFileSync(path.join(ROOT, ROUTE_REL), 'utf8');
const SPEC = JSON.parse(fs.readFileSync(path.join(ROOT, SPEC_REL), 'utf8')) as unknown;

describe('the extractor can select, and can fail (#3080)', () => {
    it('finds the shorthand identifiers in a capabilities literal', () => {
        const synthetic = [
            '        capabilities: {',
            '            alpha,',
            '            beta,',
            '        },',
            '        latencyMs: 1,',
        ].join('\n');
        expect(emittedCapabilities(synthetic)).toEqual(['alpha', 'beta']);
    });

    it('returns EMPTY when there is no capabilities literal — which the floor then catches', () => {
        // The failure mode that matters: a renamed field makes the extractor
        // match nothing, and an empty set satisfies "every emitted key is
        // documented" vacuously. The floor below is what turns that into a
        // failure rather than a pass.
        expect(emittedCapabilities('no such literal here')).toEqual([]);
        expect(emittedCapabilities('capabilities: {')).toEqual([]);
    });

    it('does not mistake a non-shorthand line for a capability', () => {
        const synthetic = [
            '        capabilities: {',
            '            alpha,',
            "            label: 'x',",
            '        },',
        ].join('\n');
        expect(emittedCapabilities(synthetic)).toEqual(['alpha']);
    });

    it('documentedCapabilities RESOLVES a $ref, which is the shape the generator emits', () => {
        // The bug this guard shipped with on its first run, kept as a control:
        // a named schema lands in `components.schemas` and the response is a
        // `$ref`, so an inline-only reader reports every capability missing.
        const viaRef = {
            paths: {
                '/api/readyz': {
                    get: {
                        responses: {
                            '200': {
                                content: {
                                    'application/json': {
                                        schema: { $ref: '#/components/schemas/Report' },
                                    },
                                },
                            },
                        },
                    },
                },
            },
            components: {
                schemas: {
                    Report: { properties: { capabilities: { properties: { alpha: {}, beta: {} } } } },
                },
            },
        };
        expect(documentedCapabilities(viaRef)).toEqual(['alpha', 'beta']);
        // A dangling ref resolves to nothing rather than throwing — and the
        // floor in the live assertion is what makes that visible.
        const dangling = { ...viaRef, components: { schemas: {} } };
        expect(documentedCapabilities(dangling)).toEqual([]);
    });

    it('documentedCapabilities reads a spec shape, and answers empty for a spec without the path', () => {
        expect(documentedCapabilities({ paths: {} })).toEqual([]);
        expect(
            documentedCapabilities({
                paths: {
                    '/api/readyz': {
                        get: {
                            responses: {
                                '200': {
                                    content: {
                                        'application/json': {
                                            schema: {
                                                properties: {
                                                    capabilities: { properties: { alpha: {} } },
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                },
            }),
        ).toEqual(['alpha']);
    });
});

describe('readyz capabilities are documented (#3080)', () => {
    it('[readyz-capabilities] every capability the route emits is in the spec', () => {
        const emitted = emittedCapabilities(SOURCE);
        const documented = documentedCapabilities(SPEC);
        console.log(
            `[readyz-capabilities] ${emitted.length} emitted, ${documented.length} documented: `
                + `${emitted.join(', ')}`,
        );
        // The FLOOR. Ten today; the bar sits well under that and far above
        // zero, because it is here to catch an extraction that stopped
        // resolving rather than to track growth.
        expect(emitted.length).toBeGreaterThanOrEqual(8);

        const undocumented = emitted.filter((k) => !documented.includes(k)).sort();
        if (undocumented.length > 0) {
            throw new Error(
                `${undocumented.length} capability(ies) are emitted by ${ROUTE_REL} and `
                    + `described nowhere in ${SPEC_REL}:\n\n`
                    + undocumented.map((k) => `  ${k}`).join('\n')
                    + '\n\nAdd them to the readiness response schema in '
                    + '`src/lib/openapi/paths/ops.paths.ts` and run '
                    + '`npm run openapi:generate`. A capability nobody documented is one '
                    + 'an operator automating against this probe cannot see — which is '
                    + 'exactly how `documentStorage` and `cardHealth` went eight months '
                    + 'undescribed while the route\'s own docblock claimed to be the '
                    + 'response shape.',
            );
        }
    });

    it('the spec does not describe a capability the route stopped emitting', () => {
        // The other direction, and the cheaper mistake: a removed capability
        // left in the document tells a client to expect a field that will
        // never arrive. Same argument as the baseline's no-stale-entries rule.
        const emitted = emittedCapabilities(SOURCE);
        const documented = documentedCapabilities(SPEC);
        expect(documented.length).toBeGreaterThanOrEqual(8);
        const stale = documented.filter((k) => !emitted.includes(k)).sort();
        expect({ describedButNotEmitted: stale }).toEqual({ describedButNotEmitted: [] });
    });
});
