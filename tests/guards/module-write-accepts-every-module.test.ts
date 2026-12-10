/**
 * The module write accepts EVERY module the product has — #3339.
 *
 * ## What happened
 *
 * `UpdateModulesSchema` validated against a hand-listed tuple of SEVEN module
 * keys while `ALL_MODULES` held NINE. `GRAIN` and `EXCHANGE` could not be
 * expressed, and because the write REPLACES the stored list rather than
 * merging into it:
 *
 *   · a farm with no settings row has ALL modules enabled (the documented
 *     backward-compatible default), so the admin screen loaded with nine
 *     switches on and sent nine values — **refused with a 400**;
 *   · the only payload the route accepted was one that switched those two
 *     modules off, which took the grain surface and the marketplace down (38
 *     gate sites read `GRAIN`, 15 read `EXCHANGE`) with no way to switch them
 *     back on, because the enum still refused the values.
 *
 * So the screen had two outcomes and both were wrong. `.strip()` was no help:
 * it drops unknown OBJECT keys, not out-of-enum ARRAY members.
 *
 * It stayed invisible because the feature had never worked. Measured on
 * production: 3 live tenants, 0 with a customised `TenantModuleSettings`.
 * Nobody had a customised row to notice with.
 *
 * ## Why this guard rather than trusting the fix
 *
 * The schema now derives from `z.nativeEnum(ModuleKey)`, so today it cannot
 * drift. This exists because the FAILURE MODE is a second list, and a future
 * change could reintroduce one — a narrowed subset "for safety", or a literal
 * tuple added back when somebody wants a custom error message. The property
 * worth holding is not "it uses nativeEnum" but "every module the product
 * ships can be written", so that is what is asserted, in both directions and
 * through the schema's own `safeParse` rather than by reading its source.
 */
import { ModuleKey } from '@prisma/client';

import { UpdateModulesSchema } from '@/app-layer/schemas/tenant-config.schemas';
import { ALL_MODULES } from '@/lib/modules';

/** Which module keys does the write schema actually accept? Asked, not read. */
function acceptedModules(): string[] {
    return Object.values(ModuleKey).filter(
        (k) => UpdateModulesSchema.safeParse({ enabledModules: [k] }).success,
    );
}

describe('the module write accepts every module (#3339)', () => {
    it('[module-write] ranges over a real vocabulary', () => {
        console.log(
            `[module-write] ${ALL_MODULES.length} module(s) in ALL_MODULES; `
                + `${Object.values(ModuleKey).length} in the database enum`,
        );
        // A floor, so an emptied vocabulary cannot satisfy the assertions
        // below over nothing. 9 → 7 (#3470 phase 3): AUTOMATION and PROCESSES
        // left the enum with the surfaces they gated. Both numbers move
        // together on purpose — the whole point of this guard is that the
        // hand-written list and the database enum agree, so a floor that moved
        // on one and not the other would be the drift it exists to catch.
        expect(ALL_MODULES.length).toBeGreaterThanOrEqual(7);
        expect(Object.values(ModuleKey).length).toBeGreaterThanOrEqual(7);
    });

    it('every module in ALL_MODULES can be written', () => {
        const refused = ALL_MODULES.filter(
            (m) => !UpdateModulesSchema.safeParse({ enabledModules: [m] }).success,
        ).sort();
        if (refused.length > 0) {
            throw new Error(
                `${refused.length} module(s) exist and cannot be saved: ${refused.join(', ')}.\n\n`
                    + 'The write REPLACES the enabled list, and a farm with no settings row has '
                    + 'every module on by default — so a module the schema refuses makes the '
                    + "admin screen's own default payload a 400, and the only saveable payload "
                    + 'one that disables that module irreversibly. Derive the enum from '
                    + '`ModuleKey` instead of listing it (#3339).',
            );
        }
        expect(refused).toEqual([]);
    });

    it('ACCEPTS the default payload — all seven, which is what the admin page sends', () => {
        // The exact case that was a 400. Asserted as the whole array rather
        // than per key, because the defect was in an ARRAY member position:
        // `enabledModules[7]` was the first refused index, so a per-key test
        // that happened to order GRAIN first would have caught it and one
        // ordering it last might not.
        const r = UpdateModulesSchema.safeParse({ enabledModules: [...ALL_MODULES] });
        expect({ accepted: r.success }).toEqual({ accepted: true });
    });

    it('and still REFUSES a key the product does not have — the control', () => {
        // Without this, widening the enum to `z.string()` would satisfy every
        // assertion above while accepting anything, and the usecase would
        // store a module key nothing can read.
        expect(UpdateModulesSchema.safeParse({ enabledModules: ['VENDORS'] }).success).toBe(false);
        expect(UpdateModulesSchema.safeParse({ enabledModules: [''] }).success).toBe(false);
        expect(UpdateModulesSchema.safeParse({ enabledModules: ['journal'] }).success).toBe(false);
    });

    it('the accepted set EQUALS the database enum, both directions', () => {
        // The drift check. A module added to the schema but not to
        // `ALL_MODULES` is a key the UI will never offer; one added to
        // `ALL_MODULES` but not accepted here is #3339 again.
        const accepted = acceptedModules().sort();
        expect(accepted).toEqual(Object.values(ModuleKey).sort());
        expect(accepted).toEqual([...ALL_MODULES].sort());
    });
});
