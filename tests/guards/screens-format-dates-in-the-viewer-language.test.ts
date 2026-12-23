/**
 * A screen takes its dates from the locale-aware helpers (#3864).
 *
 * The functions `@/lib/format-date` exports are bound to en-GB, so a component
 * importing one shows "16 Apr 2026" to a Bulgarian reader. A client component
 * uses `useDateFormat()` and a server page `getDateFormat()`; both hand back
 * functions with the same names. `formatRelativeTime` is left out: it takes the
 * locale as an argument.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { blankNonCode } from '../helpers/blank-non-code';

const ROOT = path.resolve(__dirname, '../..');
const ENGLISH_HELPERS =
    /\b(?:formatDate|formatDateTime|formatDateTimeLong|formatDateShort|formatDateLong|formatDateCompact|formatDateRange)\b/;

/** Shrink-only. Each entry still shows English month names, and says why. */
const STILL_ENGLISH: Record<string, string> = {
    'src/app/t/[tenantSlug]/(app)/admin/moderation/HandlingStatsClient.tsx': 'moderation console: tracked on #3864',
    'src/app/t/[tenantSlug]/(app)/admin/moderation/ModerationQueueClient.tsx': 'moderation console: tracked on #3864',
    'src/app/t/[tenantSlug]/(app)/admin/access-keys/AccessKeysAdminClient.tsx': 'access keys: tracked on #3864',
    'src/app/t/[tenantSlug]/(app)/channels/for-you/ForYouClient.tsx': 'channels: tracked on #3864',
    'src/app/t/[tenantSlug]/(app)/channels/[channelId]/ChannelFeedClient.tsx': 'channels: tracked on #3864',
    'src/app/invite/[token]/page.tsx': 'invitation page: tracked on #3864',
    'src/app/invite/org/[token]/page.tsx': 'invitation page: tracked on #3864',
};

function importsEnglishHelper(source: string): boolean {
    const imports = blankNonCode(source, { strings: false }).matchAll(
        /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]@\/lib\/format-date['"]/g,
    );
    return [...imports].some((m) => ENGLISH_HELPERS.test(m[1]));
}

function screens(dir: string): string[] {
    return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap((entry) => {
        const rel = `${dir}/${entry.name}`;
        if (entry.isDirectory()) return rel === 'src/app/api' ? [] : screens(rel);
        return entry.name.endsWith('.tsx') ? [rel] : [];
    });
}

const population = [...screens('src/app'), ...screens('src/components')];
const found = population.filter((f) => importsEnglishHelper(fs.readFileSync(path.join(ROOT, f), 'utf8')));

it('the detector sees an import and ignores a comment and the locale-aware hook', () => {
    expect(importsEnglishHelper("import { formatDate } from '@/lib/format-date';")).toBe(true);
    expect(importsEnglishHelper("import {\n  toDate,\n  formatDateLong,\n} from '@/lib/format-date';")).toBe(true);
    expect(importsEnglishHelper("// import { formatDate } from '@/lib/format-date';")).toBe(false);
    expect(importsEnglishHelper("import { useDateFormat } from '@/lib/i18n/use-date-format';")).toBe(false);
});

it('no other screen takes an en-GB date helper', () => {
    expect(population.length).toBeGreaterThan(500);
    expect(found.filter((f) => !(f in STILL_ENGLISH))).toEqual([]);
});

it('no stale entries', () => {
    expect(Object.keys(STILL_ENGLISH).filter((f) => !found.includes(f))).toEqual([]);
});
