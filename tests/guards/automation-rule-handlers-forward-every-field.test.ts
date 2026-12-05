/**
 * Every field the automation rule schemas ACCEPT is forwarded — #3299.
 *
 * ## What this catches
 *
 * `POST /automation/rules` and `PUT /automation/rules/{id}` enumerate the body
 * field by field rather than spreading it. Both stopped at `nextRuleDelay`,
 * so `elseRuleId` and `scheduleConfig` — in the shared `SlaFields` spread,
 * written by the repository, honoured by the chain dispatcher — were
 * validated, accepted and DROPPED. A 201 or 200 that silently did less than
 * it was asked, with zod stripping nothing: the route did it.
 *
 * The cost was two dormant features. `scheduleConfig` had no writer anywhere,
 * so no path in this product could create a `SCHEDULE` rule the sweep would
 * act on — it ran, selected on a column nothing populated, and found nothing,
 * for ever. `elseRuleId` had exactly one writer, `canvas-rule-sync`, so a
 * branching workflow was configurable by DRAWING it and not by calling the
 * API.
 *
 * ## Why a guard rather than a test
 *
 * A test covers the two fields that were missing. This covers the NEXT one:
 * the enumeration is the hazard, so the property worth holding is that the
 * handler names every key its schema accepts. Adding a field to `SlaFields`
 * and forgetting one of the two handlers is a silent no-op, which is the
 * shape #3299 is a report of.
 *
 * It reads the SCHEMA's keys rather than a list written here, so the
 * population cannot go stale: a new field is in scope the moment it is
 * declared.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { REPO_ROOT } from '../helpers/collect-files';
import {
    CreateAutomationRuleSchema,
    UpdateAutomationRuleSchema,
} from '@/app-layer/schemas/automation.schemas';

/** A zod object's top-level keys, through the effects wrappers. */
function keysOf(schema: unknown): string[] {
    let cur = schema as { _def?: { schema?: unknown; shape?: unknown }; shape?: unknown };
    // `.superRefine()` wraps the object in a ZodEffects, so unwrap until the
    // shape appears — asserted below, because a silent `[]` here would make
    // every assertion in this file vacuous.
    for (let i = 0; i < 5 && cur && !('shape' in cur && cur.shape); i++) {
        cur = (cur as { _def?: { schema?: unknown } })._def?.schema as typeof cur;
    }
    const shape = (cur as { shape?: unknown })?.shape;
    const resolved = typeof shape === 'function'
        ? (shape as () => Record<string, unknown>)()
        : (shape as Record<string, unknown> | undefined);
    return Object.keys(resolved ?? {});
}

const HANDLERS: ReadonlyArray<[label: string, file: string, schema: unknown]> = [
    [
        'POST /automation/rules',
        'src/app/api/t/[tenantSlug]/automation/rules/route.ts',
        CreateAutomationRuleSchema,
    ],
    [
        'PUT /automation/rules/{id}',
        'src/app/api/t/[tenantSlug]/automation/rules/[id]/route.ts',
        UpdateAutomationRuleSchema,
    ],
];

describe('automation rule handlers forward every accepted field (#3299)', () => {
    it('the schemas expose a real key set — the denominator', () => {
        for (const [label, , schema] of HANDLERS) {
            const keys = keysOf(schema);
            // A floor, because `keysOf` walks zod internals: if a zod upgrade
            // changes the wrapper shape it returns `[]`, and an empty key set
            // satisfies "every key is forwarded" perfectly.
            expect({ label, count: keys.length > 8 }).toEqual({ label, count: true });
            expect(keys).toContain('elseRuleId');
            expect(keys).toContain('scheduleConfig');
            console.log(`[rule-fields] ${label}: ${keys.length} accepted key(s)`);
        }
    });

    it('every accepted key is named in its handler', () => {
        const missing: string[] = [];
        for (const [label, file, schema] of HANDLERS) {
            // Comments blanked: a docblock explaining why a field is NOT
            // forwarded would otherwise read as forwarding it — the scar-vs-
            // wound shape, and this file's own comments name both fields.
            const code = blankNonCode(readFileSync(join(REPO_ROOT, file), 'utf8'));
            for (const key of keysOf(schema)) {
                if (!new RegExp(`\\b${key}\\b`).test(code)) missing.push(`  ${label}: ${key}`);
            }
        }
        expect(missing.sort().join('\n')).toBe('');
    });

    it('the detector sees an UNforwarded field — the control', () => {
        // Without this, "no missing fields" and "the regex matches anything"
        // are the same result.
        const code = blankNonCode([
            'const x = {',
            '    name: body.name,',
            '    nextRuleId: body.nextRuleId,',
            '};',
        ].join('\n'));

        expect(new RegExp('\\bnextRuleId\\b').test(code)).toBe(true);
        expect(new RegExp('\\belseRuleId\\b').test(code)).toBe(false);

        // And a field named only in a COMMENT is not forwarded, which is the
        // false pass blanking exists to prevent.
        const commented = blankNonCode('// elseRuleId is deliberately skipped\nconst y = 1;');
        expect(new RegExp('\\belseRuleId\\b').test(commented)).toBe(false);
    });
});
