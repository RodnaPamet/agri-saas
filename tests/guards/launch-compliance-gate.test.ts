/**
 * The national launch's compliance preconditions — the controller named
 * (OD39) and, since #3856, the social features described on /privacy (OD45) —
 * and the two gaps the owner ruled do NOT block it (OD40). Step 0 used to call
 * the first "the ONLY compliance precondition", which let an operator open
 * registration before the notice described messages, channels or moderation.
 *
 * The launch opens registration to the whole country (OD29), and from that
 * moment the population reading `/privacy` stops being a cohort. So the
 * runbook must keep "Агрент ООД is registered and named on /privacy and the
 * Terms" as step 0 — before any console call. Equally, the owner ruled that a
 * deputy moderator (G-16) and the lawyer's review (G-17) are closed AFTER
 * launch: a gaps table that silently reads them as blocking would stall a
 * launch the owner authorised, and one that drops them would lose the gap.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8');

describe('launch compliance gate (OD39, OD40, OD45)', () => {
    const runbook = read('docs/runbooks/launch.md');
    const gaps = read('docs/compliance/gaps.md');

    it('step 0 of the launch checklist is the controller-registration precondition', () => {
        const checklist = runbook.slice(runbook.indexOf('## Launch-day checklist'));
        expect(checklist.length).toBeGreaterThan(0);
        const step0 = checklist.slice(0, checklist.indexOf('\n1. '));
        expect(step0).toMatch(/^## Launch-day checklist[\s\S]*\n0\. \*\*HARD PRECONDITION/);
        expect(step0).toContain('Агрент ООД');
        expect(step0).toContain('/privacy');
        expect(step0).toContain('/terms');
    });

    it('step 0 also requires the social-feature privacy text to be live (OD45, #3856)', () => {
        const checklist = runbook.slice(runbook.indexOf('## Launch-day checklist'));
        const step0 = checklist.slice(0, checklist.indexOf('\n1. '));
        expect(step0).toContain('OD45');
        expect(step0).toContain('#3757');
        expect(step0).toMatch(/direct messages/);
        // The sentence that let an operator open without it is gone.
        expect(runbook).not.toMatch(/ONLY compliance precondition/);
    });

    it('step 0 and after-registration require the Terms version to move with the name (#3846)', () => {
        const checklist = runbook.slice(runbook.indexOf('## Launch-day checklist'));
        const step0 = checklist.slice(0, checklist.indexOf('\n1. '));
        expect(step0).toContain('TERMS_VERSION');
        expect(step0).toContain('RETIRED_TERMS_VERSIONS');
        const after = read('docs/compliance/after-registration.md');
        expect(after).toContain('TERMS_VERSION');
        expect(after).toContain('RETIRED_TERMS_VERSIONS');
        // The names must be real, or the item points at nothing.
        // Comments blanked: a docblock naming the constant is not the constant.
        const terms = blankNonCode(read('src/lib/legal/terms.ts'));
        expect(terms).toMatch(/export const TERMS_VERSION = /);
        expect(terms).toMatch(/export const RETIRED_TERMS_VERSIONS/);
    });

    it('the bot-protection check comes before the launch is opened', () => {
        const checklist = runbook.slice(runbook.indexOf('## Launch-day checklist'));
        const turnstile = checklist.indexOf('TURNSTILE_SECRET_KEY');
        const open = checklist.indexOf('{"mode":"launch"}');
        expect(turnstile).toBeGreaterThan(0);
        expect(open).toBeGreaterThan(turnstile);
        expect(checklist).toContain('/api/auth/ui-config');
    });

    it.each(['G-16', 'G-17'])('%s is recorded as a known gap that does not block the launch', (id) => {
        const row = gaps.split('\n').find((l) => l.startsWith(`| ${id} |`));
        expect(row).toBeDefined();
        expect(row).toMatch(/does not block it/);
        expect(row).toMatch(/AFTER launch/);
    });

    it('G-15 (registration) stays the blocking one', () => {
        const row = gaps.split('\n').find((l) => l.startsWith('| G-15 |'));
        expect(row).toMatch(/Blocks the national launch/);
    });
});
