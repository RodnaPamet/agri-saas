/**
 * The national launch's rollback (P11.8, #1202, OD29) — the properties a
 * well-meant edit would break without any behavioural test noticing.
 *
 *   1. NO launch file references `FEATURE_FLAGS_FORCE_OFF` in code. The kill
 *      switch is an env var, unreachable from the API by design (CLAUDE.md,
 *      runtime feature flags); a rollback narrows two rows. Comments may
 *      explain this, so they are blanked before matching.
 *   2. NO launch file writes a flag row directly. Every write goes through
 *      `upsertFeatureFlag`, so it is audited in the `feature-flags` chain and
 *      invalidates the 30s flag cache. A direct `featureFlag.update` would
 *      leave a rolled-back flag serving ON for up to 30s with no record.
 *   3. The launch keys are the owner's ruling (2026-12-21), and none of the
 *      flags that were ALREADY public is among them: a rollback must never
 *      take a feature away from people who had it.
 *   4. The guard is scheduled every minute. OD29's five minutes from crossing
 *      to cohort is two readings plus a beat; a slower cron breaks it.
 *
 * Its population is the five launch files, named rather than derived, and
 * each is asserted to exist so a rename cannot empty it.
 */
import * as fs from 'fs';
import * as path from 'path';
import { blankNonCode } from '../helpers/blank-non-code';
import { LAUNCH_KEYS } from '@/app-layer/usecases/launch';
import { ALL_SCHEDULES } from '@/app-layer/jobs/schedules';

const ROOT = path.resolve(__dirname, '../..');
const LAUNCH_FILES = [
    'src/app-layer/usecases/launch.ts',
    'src/app-layer/usecases/launch-notify.ts',
    'src/app-layer/jobs/launch-rollback-guard.ts',
    'src/app/api/admin/launch/route.ts',
    'src/app/api/admin/launch/rollback/route.ts',
];

/** Production rows measured by the parent session, 2026-12-21: on for everybody. */
const ALREADY_PUBLIC = [
    'social.channels',
    'social.direct-messages',
    'social.farm-media',
    'social.farm-registration',
    'social.person-blocks',
    'social.public-profile',
    'notifications.sse',
];

export const FORCE_OFF = /\bFEATURE_FLAGS_FORCE_OFF\b/;
export const DIRECT_FLAG_WRITE = /\bfeatureFlag\s*\.\s*(update|updateMany|upsert|create|createMany|delete|deleteMany)\b/;

function code(rel: string): string {
    return blankNonCode(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
}

describe('launch rollback shape', () => {
    it('the population exists', () => {
        for (const rel of LAUNCH_FILES) expect(fs.existsSync(path.join(ROOT, rel))).toBe(true);
        console.log(`[launch-rollback-shape] files=${LAUNCH_FILES.length}`);
    });

    it('control: the matchers select what they claim to', () => {
        expect(FORCE_OFF.test('if (process.env.FEATURE_FLAGS_FORCE_OFF) {}')).toBe(true);
        expect(DIRECT_FLAG_WRITE.test('await prisma.featureFlag.update({})')).toBe(true);
        expect(DIRECT_FLAG_WRITE.test('await prisma.featureFlag.findMany({})')).toBe(false);
        // A comment explaining the rule must not trip it, and CODE that
        // survives the blanking still must.
        expect(FORCE_OFF.test(blankNonCode('// never touches FEATURE_FLAGS_FORCE_OFF\nconst a = 1;'))).toBe(false);
        expect(FORCE_OFF.test(blankNonCode('const a = process.env.FEATURE_FLAGS_FORCE_OFF;'))).toBe(true);
    });

    // Each absence is paired with a presence claim ON THE SAME READ: an
    // empty or blanked-out read would otherwise satisfy `not.toMatch` (#2558).
    const EXPORTS = /\bexport\s+(const|async\s+function|function)\b/;

    it.each(LAUNCH_FILES)('%s never references the kill switch in code', (rel) => {
        const src = code(rel);
        expect(src).toMatch(EXPORTS);
        expect(src).not.toMatch(FORCE_OFF);
    });

    it.each(LAUNCH_FILES)('%s writes no flag row directly', (rel) => {
        const src = code(rel);
        expect(src).toMatch(EXPORTS);
        expect(src).not.toMatch(DIRECT_FLAG_WRITE);
    });

    it('the launch writes through upsertFeatureFlag', () => {
        expect(code('src/app-layer/usecases/launch.ts')).toMatch(/\bupsertFeatureFlag\s*\(/);
    });

    it('the launch keys are the ruled set, and no already-public flag is one', () => {
        expect([...LAUNCH_KEYS].sort()).toEqual(['auth.open-registration', 'social.referrals']);
        for (const k of ALREADY_PUBLIC) expect(LAUNCH_KEYS as readonly string[]).not.toContain(k);
    });

    it('the guard runs every minute', () => {
        const s = ALL_SCHEDULES.find((d) => d.name === 'launch-rollback-guard');
        expect(s?.pattern).toBe('* * * * *');
    });
});
