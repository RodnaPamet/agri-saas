/**
 * Consent to send a person's AI requests to the external AI provider.
 *
 * App Store guideline 5.1.2(i) requires an app to disclose, and obtain
 * permission for, sharing personal data with a third-party AI service. Owner
 * ruling 2026-12-21: ASK ONCE, before a person's first use of any feature that
 * sends their data to the provider. Until they agree, the AI features are off
 * FOR THAT PERSON and everything else works.
 *
 * ── the server is the gate, not the screen ──
 *
 * Every route that sends a person's request to the provider calls
 * `assertAiConsent(ctx.userId)` BEFORE any work, and refuses with
 * `403 AI_CONSENT_REQUIRED` — a code distinct from every AI budget and plan
 * refusal, because the remedy is a question to the person rather than a plan
 * or a month. The web screen and the iOS screen are how a person answers; the
 * refusal is what stops an older client that has no screen from sending data
 * anyway. `tests/guards/ai-routes-require-consent.test.ts` derives the route
 * population from what imports the AI layer, so a new AI route is covered the
 * day it exists.
 *
 * ── per PERSON, versioned ──
 *
 * The record is `User.aiConsentAt` + `User.aiConsentVersion`, like the terms
 * acceptance. It is per person, not per farm: the agreement is about the
 * person's own words and photos. Consent counts only for the CURRENT
 * `AI_CONSENT_VERSION`; bump it when what is sent, or to whom, changes, and
 * everybody is asked again rather than held to a description they never saw.
 *
 * ── out of scope, deliberately ──
 *
 * Jobs that call the provider for the PLATFORM rather than for a person's
 * request — news extraction, МЗХ readers, support-scheme extraction, notice
 * scoring, the agronomy copilot's signal explanations, the supplier-leaflet
 * reader run by the platform operator — are not gated here. They are listed in
 * `docs/implementation-notes/2026-12-21-ai-consent.md`. The ONE job that does
 * process a person's own words, `memory-extract`, skips anyone without current
 * consent, so withdrawing also stops it.
 */
import { prisma } from '@/lib/prisma';
import { codedForbidden } from '@/lib/errors/types';

/**
 * The wording a person agrees to. An ISO date, bumped when the disclosure
 * changes — the provider, what is sent, or what the provider may do with it.
 */
export const AI_CONSENT_VERSION = '2026-12-21';

/** The provider named on the consent screen and in the privacy notice. */
export const AI_PROVIDER_NAME = 'Anthropic';

export interface AiConsentRow {
    aiConsentAt: Date | null;
    aiConsentVersion: string | null;
}

export interface AiConsentState {
    /** When the CURRENT agreement was given, or null. */
    consentedAt: string | null;
    /** The version the person agreed to, or null. May be an older one. */
    version: string | null;
    /** The version a client must show and send back. */
    currentVersion: string;
    /** The provider the screen names. */
    provider: string;
    /** True ⇒ show the screen before any AI feature; AI routes answer 403. */
    required: boolean;
}

export function hasCurrentAiConsent(row: AiConsentRow | null | undefined): boolean {
    return row?.aiConsentAt != null && row.aiConsentVersion === AI_CONSENT_VERSION;
}

export function aiConsentState(row: AiConsentRow | null | undefined): AiConsentState {
    const current = hasCurrentAiConsent(row);
    return {
        consentedAt: current && row?.aiConsentAt ? row.aiConsentAt.toISOString() : null,
        version: row?.aiConsentVersion ?? null,
        currentVersion: AI_CONSENT_VERSION,
        provider: AI_PROVIDER_NAME,
        required: !current,
    };
}

export async function readAiConsent(userId: string): Promise<AiConsentRow | null> {
    return prisma.user.findUnique({
        where: { id: userId },
        select: { aiConsentAt: true, aiConsentVersion: true },
    });
}

/**
 * Refuse unless this person has agreed to the current wording.
 *
 * Fails CLOSED on a read error — the opposite of the age hold — because the
 * failure direction here sends a person's data to a third party they did not
 * agree to, while a refused AI request costs them one retry.
 */
export async function assertAiConsent(userId: string): Promise<void> {
    const row = await readAiConsent(userId);
    if (!hasCurrentAiConsent(row)) {
        throw codedForbidden(
            'AI_CONSENT_REQUIRED',
            'Agree to AI processing before using this feature.',
            { provider: AI_PROVIDER_NAME, currentVersion: AI_CONSENT_VERSION },
        );
    }
}

/**
 * Record agreement to the current wording. Idempotent: agreeing again to the
 * SAME version keeps the first time, because the timestamp is the record of
 * when the person agreed, not of the latest click.
 */
export async function recordAiConsent(userId: string): Promise<AiConsentState> {
    await prisma.user.updateMany({
        where: {
            id: userId,
            OR: [{ aiConsentAt: null }, { NOT: { aiConsentVersion: AI_CONSENT_VERSION } }],
        },
        data: { aiConsentAt: new Date(), aiConsentVersion: AI_CONSENT_VERSION },
    });
    return aiConsentState(await readAiConsent(userId));
}

/** Withdraw. AI features stop for this person on their next request. */
export async function withdrawAiConsent(userId: string): Promise<AiConsentState> {
    await prisma.user.update({
        where: { id: userId },
        data: { aiConsentAt: null, aiConsentVersion: null },
    });
    return aiConsentState(null);
}
