/**
 * Consent to send a person's VOICE to the speech service (#3902).
 *
 * Separate from `./ai-consent` in every way that matters: another company
 * (Google, not Anthropic), another kind of data, its own version and columns.
 * Agreeing to one is not agreeing to the other, and a change in one text does
 * not ask everybody about both. Dictation needs both, because the text it
 * returns goes to the assistant next.
 *
 * The text a client shows must say these things: the recording goes to Google
 * and is processed in the EU; the names of the farm's parcels, products and
 * people go with it so they are heard right; neither is kept by us.
 *
 * Version 2026-12-27 says a fourth: where the farm has the AI voice on, the text
 * of an answer goes to the same company to be read aloud. An agreement to the
 * words before it still covers DICTATION, whose terms did not change, so a phone
 * with those words goes on listening. It does not cover the voice.
 *
 * Withdrawing the AI agreement clears this one too (`withdrawAiConsent`), so
 * agreeing to AI again later never switches the microphone back on by itself.
 */
import { prisma } from '@/lib/prisma';
import { codedForbidden } from '@/lib/errors/types';

/** Bumped when the company, what is sent or what is done with it changes. */
export const VOICE_CONSENT_VERSION = '2026-12-27';

/** The words that cover dictation: these, and the ones before the AI voice. */
const DICTATION_VERSIONS: readonly string[] = ['2026-12-24', VOICE_CONSENT_VERSION];

/** Whether a client may record an agreement to these words. */
export const isVoiceConsentVersion = (version: unknown): version is string =>
    typeof version === 'string' && DICTATION_VERSIONS.includes(version);

export const VOICE_PROVIDER_NAME = 'Google';

export interface VoiceConsentRow {
    voiceConsentAt: Date | null;
    voiceConsentVersion: string | null;
}

export interface VoiceConsentState {
    /** When the CURRENT agreement was given, or null. */
    consentedAt: string | null;
    /** The version the person agreed to, or null. May be an older one. */
    version: string | null;
    /** The version a client must show and send back. */
    currentVersion: string;
    provider: string;
    /** True ⇒ ask before recording; the endpoint answers 403. The AI voice asks for `version` = `currentVersion`. */
    required: boolean;
}

const VOICE_CONSENT_SELECT = { voiceConsentAt: true, voiceConsentVersion: true } as const;

function covers(row: VoiceConsentRow | null | undefined, use: 'dictation' | 'ai_voice'): boolean {
    if (row?.voiceConsentAt == null) return false;
    return use === 'ai_voice'
        ? row.voiceConsentVersion === VOICE_CONSENT_VERSION
        : isVoiceConsentVersion(row.voiceConsentVersion);
}

export function voiceConsentState(row: VoiceConsentRow | null | undefined): VoiceConsentState {
    const current = covers(row, 'dictation');
    return {
        consentedAt: current && row?.voiceConsentAt ? row.voiceConsentAt.toISOString() : null,
        version: row?.voiceConsentVersion ?? null,
        currentVersion: VOICE_CONSENT_VERSION,
        provider: VOICE_PROVIDER_NAME,
        required: !current,
    };
}

export async function readVoiceConsent(userId: string): Promise<VoiceConsentRow | null> {
    return prisma.user.findUnique({ where: { id: userId }, select: VOICE_CONSENT_SELECT });
}

/** Read on every request, so withdrawing works from the next one. Fails CLOSED, like `assertAiConsent`. */
export async function assertVoiceConsent(userId: string, use: 'dictation' | 'ai_voice' = 'dictation'): Promise<void> {
    if (!covers(await readVoiceConsent(userId), use)) {
        throw codedForbidden('VOICE_CONSENT_REQUIRED', 'Agree to voice processing before dictating.', {
            provider: VOICE_PROVIDER_NAME,
            currentVersion: VOICE_CONSENT_VERSION,
        });
    }
}

/**
 * Idempotent: agreeing again to the SAME version keeps the first time. `version`
 * is that of the words the person SAW. An older one never replaces a newer: a
 * second phone with the old words must not take the AI voice away.
 */
export async function recordVoiceConsent(
    userId: string,
    version: string = VOICE_CONSENT_VERSION,
): Promise<VoiceConsentState> {
    await prisma.user.updateMany({
        where: {
            id: userId,
            OR: [{ voiceConsentAt: null }, { NOT: { voiceConsentVersion: { in: [version, VOICE_CONSENT_VERSION] } } }],
        },
        data: { voiceConsentAt: new Date(), voiceConsentVersion: version },
    });
    return voiceConsentState(await readVoiceConsent(userId));
}

export async function withdrawVoiceConsent(userId: string): Promise<VoiceConsentState> {
    await prisma.user.update({
        where: { id: userId },
        data: { voiceConsentAt: null, voiceConsentVersion: null },
    });
    return voiceConsentState(null);
}
