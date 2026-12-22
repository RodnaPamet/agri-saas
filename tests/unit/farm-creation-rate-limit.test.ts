/**
 * Every route that creates a farm or an organization names the creation
 * budget. The two farm doors must share ONE scope, or switching door hands the
 * same person a fresh allowance.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FARM_CREATE_LIMIT, API_MUTATION_LIMIT } from '@/lib/security/rate-limit';
import { blankNonCode } from '../helpers/blank-non-code';

const ROUTES: ReadonlyArray<[string, string]> = [
    ['src/app/api/me/farms/route.ts', 'farm-create'],
    ['src/app/api/org/[orgSlug]/tenants/route.ts', 'farm-create'],
    ['src/app/api/org/route.ts', 'org-create'],
];

describe('creating farms and organizations is budgeted', () => {
    it.each(ROUTES)('%s spends the %s budget', (file, scope) => {
        const src = blankNonCode(readFileSync(join(process.cwd(), file), 'utf8'), { strings: false });
        expect(src).toContain(`rateLimit: { config: FARM_CREATE_LIMIT, scope: '${scope}' }`);
    });

    it('is far tighter than the default mutation tier', () => {
        const perHour = (c: { maxAttempts: number; windowMs: number }) =>
            (c.maxAttempts / c.windowMs) * 3_600_000;
        expect(perHour(FARM_CREATE_LIMIT)).toBe(10);
        expect(perHour(API_MUTATION_LIMIT)).toBeGreaterThan(perHour(FARM_CREATE_LIMIT) * 100);
    });
});
