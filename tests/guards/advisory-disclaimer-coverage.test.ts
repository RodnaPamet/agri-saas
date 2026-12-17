/**
 * Structural ratchet — advisory disclaimer coverage (feat/ai-evals-safety).
 *
 * The safety advisor MUST attach the disclaimer to EVERY result, on every
 * path (answer, refusal, escalation, no-sources). This guard locks that
 * invariant two ways:
 *
 *   1. The disclaimer constant is non-empty and mentions "agronomist".
 *   2. Every value the advisor returns is constructed via the single
 *      `makeResult(...)` helper (which stamps the disclaimer) — i.e. the
 *      advisor never builds an `AdvisoryResult` object literal that could
 *      omit the disclaimer. We assert this structurally: the source has
 *      no bare `return { ... }` AdvisoryResult literals, only
 *      `return makeResult({ ... })`.
 *   3. A behavioural smoke check: a refusal path result carries the
 *      disclaimer constant.
 *
 * Since #3505 the disclaimer is per LANGUAGE (Bulgarian for a question in
 * Cyrillic), so (1) holds for every locale, the helper stamps
 * `advisoryDisclaimer(locale)` rather than one constant, and the same
 * structural rule covers the second result builder — the knowledge-ask guard
 * (`knowledge-guard.ts`), which is what the live route returns behind
 * `ai.advisor-routing`.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { makeRequestContext } from '../helpers/make-context';
import {
    ADVISORY_DISCLAIMER,
    ADVISORY_DISCLAIMER_BG,
    advisoryDisclaimer,
} from '@/app-layer/ai/safety/disclaimer';
import { LOCALES } from '@/lib/i18n/locales';
import { guardKnowledgeAnswer } from '@/app-layer/ai/safety/knowledge-guard';

jest.mock('@/lib/prisma', () => ({ __esModule: true, default: {}, prisma: {} }));

import { askAgronomyAdvisor, type AdvisorDeps } from '@/app-layer/ai/safety/advisor';

const SAFETY_DIR = join(__dirname, '..', '..', 'src', 'app-layer', 'ai', 'safety');
const ADVISOR_SRC = join(SAFETY_DIR, 'advisor.ts');
const KNOWLEDGE_GUARD_SRC = join(SAFETY_DIR, 'knowledge-guard.ts');

/** Every result builder and the helper that must stamp the disclaimer in it. */
const RESULT_BUILDERS = [
    { name: 'advisor.ts', file: ADVISOR_SRC, helper: 'makeResult' },
    { name: 'knowledge-guard.ts', file: KNOWLEDGE_GUARD_SRC, helper: 'makeGuardedResult' },
] as const;

describe('advisory disclaimer ratchet', () => {
    it('the disclaimer constant is non-empty and names an agronomist', () => {
        expect(ADVISORY_DISCLAIMER.trim().length).toBeGreaterThan(0);
        expect(ADVISORY_DISCLAIMER.toLowerCase()).toContain('agronomist');
    });

    it('the Bulgarian disclaimer names an agronomist too', () => {
        expect(ADVISORY_DISCLAIMER_BG.trim().length).toBeGreaterThan(0);
        expect(ADVISORY_DISCLAIMER_BG.toLowerCase()).toContain('агроном');
    });

    it('every locale has a non-empty disclaimer', () => {
        for (const locale of LOCALES) {
            expect({ locale, ok: advisoryDisclaimer(locale).trim().length > 0 }).toEqual({
                locale,
                ok: true,
            });
        }
    });

    it.each(RESULT_BUILDERS)(
        'every return in $name goes through $helper (no bare result literals)',
        ({ file, helper }) => {
            const src = readFileSync(file, 'utf8');
            // No result-shaped object literal may be returned directly: a
            // result carries an `answer:` key, and it must only ever be
            // assembled inside the helper. A bare `return { answer: ... }`
            // would bypass the disclaimer stamp — ban it. (Other small helper
            // literals like `return { facts, citation }` don't match.)
            const resultShaped = /return\s*\{[^}]*\banswer:\s/.test(src);
            expect(resultShaped).toBe(false);
            // The helper must stamp the per-locale disclaimer.
            expect(src).toContain('disclaimer: advisoryDisclaimer(locale)');
            // And every result is produced via the helper.
            expect(src).toContain(`return ${helper}(`);
        },
    );

    it('behavioural: the knowledge guard stamps the disclaimer in the question\'s language', () => {
        const bg = guardKnowledgeAnswer('Каква е дозата на декар?', { answer: 'x', sources: [] });
        expect(bg.disclaimer).toBe(ADVISORY_DISCLAIMER_BG);
        const en = guardKnowledgeAnswer('When should I plant tomatoes?', { answer: 'x', sources: [] });
        expect(en.disclaimer).toBe(ADVISORY_DISCLAIMER);
    });

    it('behavioural: a refusal carries the disclaimer constant', async () => {
        const deps: AdvisorDeps = {
            async retrieve() {
                return [];
            },
            async getPesticideSafety() {
                return null;
            },
            async completeWithRouting() {
                return { text: '', parsed: undefined };
            },
            async audit() {
                /* no-op */
            },
        };
        const res = await askAgronomyAdvisor(
            makeRequestContext('ADMIN'),
            'What dose per hectare?',
            { productItemId: 'missing' },
            deps,
        );
        expect(res.refused).toBe(true);
        expect(res.disclaimer).toBe(ADVISORY_DISCLAIMER);
        expect(res.disclaimer.toLowerCase()).toContain('agronomist');
    });
});
