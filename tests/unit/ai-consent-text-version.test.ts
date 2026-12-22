/**
 * The web bundle sends the version of the WORDS it shows, not the server's
 * `currentVersion` — so a page left open across a deploy cannot record
 * agreement to text the person never saw (owner ruling 2026-12-22).
 *
 * That only works while the two constants agree in the same commit: a text
 * change ships with a version bump, and a version bump ships with the text.
 */
import { AI_CONSENT_TEXT_VERSION } from '@/components/ai/ai-consent';
import { AI_CONSENT_VERSION } from '@/lib/legal/ai-consent';

it('the bundle\u2019s text version is the server\u2019s consent version', () => {
    expect(AI_CONSENT_TEXT_VERSION).toBe(AI_CONSENT_VERSION);
});
