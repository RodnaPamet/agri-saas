/**
 * Two properties of the retention periods that no integration run would show
 * (screening of #3811, 2026-12-22).
 */
import { monthsBefore, retentionCutoffs } from '@/app-layer/jobs/personal-data-retention';
import { AI_USAGE_PERSON_LINK_MONTHS, DIRECT_CONVERSATION_RETENTION_MONTHS, SESSION_RETENTION_DAYS } from '@/lib/privacy/retention-periods';
import { ACCESS_TOKEN_TTL_SECONDS, REFRESH_TOKEN_TTL_SECONDS } from '@/lib/auth/native/refresh-tokens';
import { SESSION_IDLE_MAX_AGE_MINUTES, SESSION_MAX_AGE_SECONDS } from '@/lib/auth/session-lifetime';

describe('a session row outlives every token that can still name it', () => {
    // The per-request session check ACCEPTS a token whose row is missing (a
    // session minted before rows existed), so a row deleted while a token
    // naming it could still be presented would turn that token back on.
    // Deleting only rows that ended longer ago than any token lives is what
    // makes the deletion safe.
    it('SESSION_RETENTION_DAYS is longer than the longest token or session window', () => {
        const day = 24 * 60 * 60;
        const longest = Math.max(
            REFRESH_TOKEN_TTL_SECONDS,
            ACCESS_TOKEN_TTL_SECONDS,
            SESSION_MAX_AGE_SECONDS,
            // The tenant setting is capped at this (`mfa.schemas.ts`, max 43200).
            SESSION_IDLE_MAX_AGE_MINUTES * 60,
        );
        expect(SESSION_RETENTION_DAYS * day).toBeGreaterThan(longest);
    });
});

describe('monthsBefore clamps to the last day of the target month', () => {
    it.each([
        ['2028-02-29T10:00:00Z', 12, '2027-02-28T10:00:00.000Z'],
        ['2027-03-31T10:00:00Z', 1, '2027-02-28T10:00:00.000Z'],
        ['2028-03-31T10:00:00Z', 1, '2028-02-29T10:00:00.000Z'],
        ['2026-12-22T08:30:00Z', 12, '2025-12-22T08:30:00.000Z'],
        ['2027-01-31T00:00:00Z', 2, '2026-11-30T00:00:00.000Z'],
    ])('%s minus %i months is %s', (from, months, expected) => {
        expect(monthsBefore(new Date(from), months).toISOString()).toBe(expected);
    });

    it('is what the AI-usage cutoff uses', () => {
        expect(retentionCutoffs(new Date('2028-02-29T10:00:00Z')).aiUsage.toISOString())
            .toBe(monthsBefore(new Date('2028-02-29T10:00:00Z'), AI_USAGE_PERSON_LINK_MONTHS).toISOString());
    });

    it('is what the direct-conversation cutoff uses: 24 calendar months, not 730 days', () => {
        expect(DIRECT_CONVERSATION_RETENTION_MONTHS).toBe(24);
        expect(retentionCutoffs(new Date('2028-02-29T10:00:00Z')).directConversations.toISOString())
            .toBe('2026-02-28T10:00:00.000Z');
    });
});
