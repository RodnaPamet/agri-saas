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
 * `User` holds the current state; each change of either switch also adds one
 * `AiConsentEvent`, the history of what was agreed to and when (#3794).
 *
 * ── two switches (owner ruling 2026-12-22) ──
 *
 * The first is the agreement above: AI features may send what the person gives
 * them. The second, «Асистентът да вижда данните на стопанството», is whether the
 * ASSISTANT may also read the farm's records, earlier conversations and
 * remembered notes and send those. Both are off until the person turns them
 * on, and the second counts only while the first is current. The assistant
 * route reads it from `assertAiConsent`'s answer and, while it is off, sends
 * the question alone (the stream route's `const { extraData: farmData } =
 * await assertAiConsent(...)`). The knowledge answer reads it too: without it
 * it searches the shared catalogue only. The field briefing is made only with
 * it — `assertAiExtraDataConsent` refuses with `AI_EXTRA_DATA_CONSENT_REQUIRED`
 * otherwise, because the briefing IS the farm's data and has no question-only
 * form.
 * Version 2026-12-21 said «Само това, което изпращате», which was not true of
 * the assistant; that is why the version moved and everybody is asked again.
 * Version 2026-12-26 (#3977) adds the stock with its prices, and names what was
 * already sent and not named: an attached file, a delivery note, the names of
 * the records the assistant opens or fills. The phone's build with these words
 * went out first (agrent-ios#944): one without them is told to update.
 *
 * ── out of scope, deliberately ──
 *
 * Jobs that call the provider for the PLATFORM rather than for a person's
 * request — news extraction, МЗХ readers, support-scheme extraction, notice
 * scoring, the supplier-leaflet
 * reader run by the platform operator — are not gated here. They are listed in
 * `docs/implementation-notes/2026-12-21-ai-consent.md`. The ONE job that does
 * process a person's own words, `memory-extract`, skips anyone without current
 * consent, so withdrawing also stops it.
 */
import { prisma } from '@/lib/prisma';
import { lockUserRowForWrite, refuseErasedAccount } from '@/lib/db/user-row-lock';
import { codedForbidden } from '@/lib/errors/types';
import { normaliseClient } from '@/lib/observability/usage-counter';

/**
 * The wording a person agrees to. An ISO date, bumped when the disclosure
 * changes — the provider, what is sent, or what the provider may do with it.
 * Both switches are recorded against it.
 */
export const AI_CONSENT_VERSION = '2026-12-26';

/** The provider named on the consent screen and in the privacy notice. */
export const AI_PROVIDER_NAME = 'Anthropic';

export interface AiConsentRow {
    aiConsentAt: Date | null;
    aiConsentVersion: string | null;
    aiExtraDataConsentAt?: Date | null;
    aiExtraDataConsentVersion?: string | null;
}

export interface AiExtraDataState {
    /** True ⇒ the assistant may read and send the farm's records. */
    enabled: boolean;
    /** When the CURRENT second agreement was given, or null. */
    consentedAt: string | null;
    /** The version the second switch was turned on under, or null. */
    version: string | null;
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
    /** The second switch. */
    extraData: AiExtraDataState;
}

/** The columns every reader selects, so the two switches are read together. */
export const AI_CONSENT_SELECT = {
    aiConsentAt: true,
    aiConsentVersion: true,
    aiExtraDataConsentAt: true,
    aiExtraDataConsentVersion: true,
} as const;

export function hasCurrentAiConsent(row: AiConsentRow | null | undefined): boolean {
    return row?.aiConsentAt != null && row.aiConsentVersion === AI_CONSENT_VERSION;
}

/**
 * The second switch, which means nothing without the first: a person who
 * withdrew, or has not answered the current wording, has no extra data on.
 */
export function hasCurrentExtraDataConsent(row: AiConsentRow | null | undefined): boolean {
    return (
        hasCurrentAiConsent(row)
        && row?.aiExtraDataConsentAt != null
        && row.aiExtraDataConsentVersion === AI_CONSENT_VERSION
    );
}

export function aiConsentState(row: AiConsentRow | null | undefined): AiConsentState {
    const current = hasCurrentAiConsent(row);
    const extra = hasCurrentExtraDataConsent(row);
    return {
        consentedAt: current && row?.aiConsentAt ? row.aiConsentAt.toISOString() : null,
        version: row?.aiConsentVersion ?? null,
        currentVersion: AI_CONSENT_VERSION,
        provider: AI_PROVIDER_NAME,
        required: !current,
        extraData: {
            enabled: extra,
            consentedAt: extra && row?.aiExtraDataConsentAt ? row.aiExtraDataConsentAt.toISOString() : null,
            version: row?.aiExtraDataConsentVersion ?? null,
        },
    };
}

export async function readAiConsent(userId: string): Promise<AiConsentRow | null> {
    return prisma.user.findUnique({ where: { id: userId }, select: AI_CONSENT_SELECT });
}

/** What an AI route may send, once `assertAiConsent` has let it through. */
export interface AiConsentGrant {
    /** The second switch: farm records, earlier conversations, remembered notes. */
    readonly extraData: boolean;
}

/**
 * Refuse unless this person has agreed to the current wording, and answer
 * whether the second switch is on too — read in the same query, so a route
 * cannot check one and forget the other.
 *
 * Fails CLOSED on a read error — the opposite of the age hold — because the
 * failure direction here sends a person's data to a third party they did not
 * agree to, while a refused AI request costs them one retry.
 */
export async function assertAiConsent(userId: string): Promise<AiConsentGrant> {
    const row = await readAiConsent(userId);
    if (!hasCurrentAiConsent(row)) {
        throw codedForbidden(
            'AI_CONSENT_REQUIRED',
            'Agree to AI processing before using this feature.',
            { provider: AI_PROVIDER_NAME, currentVersion: AI_CONSENT_VERSION },
        );
    }
    return { extraData: hasCurrentExtraDataConsent(row) };
}

/**
 * Refuse unless BOTH switches are on, for a feature that exists only to send
 * farm data — the field briefing (owner ruling 2026-12-22). Without the first
 * it is the same `AI_CONSENT_REQUIRED`; with the first and not the second it is
 * `AI_EXTRA_DATA_CONSENT_REQUIRED`, a code of its own because the remedy is a
 * different question: the person has already agreed to AI features.
 */
export async function assertAiExtraDataConsent(userId: string): Promise<void> {
    const { extraData } = await assertAiConsent(userId);
    if (!extraData) {
        throw codedForbidden(
            'AI_EXTRA_DATA_CONSENT_REQUIRED',
            "Allow the assistant to see the farm's data before using this feature.",
            { provider: AI_PROVIDER_NAME, currentVersion: AI_CONSENT_VERSION },
        );
    }
}

/** Where a change was made: the platform, or null when the request does not say. */
export type ConsentClient = 'web' | 'ios' | 'android' | null;

/**
 * The phone names itself in `X-Agrent-Client`. The website sends no such
 * header, but it is the one caller without an `Authorization` header: its
 * session is a cookie, the phone's is a bearer token.
 */
export function consentClientOf(req: { headers: Pick<Headers, 'get'> }): ConsentClient {
    const platform = normaliseClient(req.headers.get('x-agrent-client')).split('/')[0];
    if (platform === 'ios' || platform === 'android' || platform === 'web') return platform;
    return platform === 'unknown' && !req.headers.get('authorization') ? 'web' : null;
}

type ConsentColumns = Partial<AiConsentRow & { voiceConsentAt: null; voiceConsentVersion: null }>;

const EXTRA_OFF = { aiExtraDataConsentAt: null, aiExtraDataConsentVersion: null } as const;
/** Both switches, and the voice agreement that means nothing without the first. */
const ALL_OFF = {
    aiConsentAt: null,
    aiConsentVersion: null,
    ...EXTRA_OFF,
    voiceConsentAt: null,
    voiceConsentVersion: null,
} as const;

/** The history row for one switch, or none when it did not change (#3794). */
function changeOf(
    which: 'AI' | 'EXTRA_DATA',
    before: { at?: Date | null; version?: string | null },
    after: { at?: Date | null; version?: string | null },
): { switch: 'AI' | 'EXTRA_DATA'; on: boolean; version: string }[] {
    const wasOn = before.at != null;
    const on = after.at != null;
    // Agreeing to a NEWER text is a change too: it is what they agreed to.
    if (wasOn === on && (!on || before.version === after.version)) return [];
    // Off records the text that was withdrawn, which `User` no longer holds.
    return [{ switch: which, on, version: (on ? after.version : before.version) ?? AI_CONSENT_VERSION }];
}

/**
 * The ONE way the two switches change: the row is locked, `next` decides from
 * what it holds, and `User` and `AiConsentEvent` are written together or not at
 * all. The lock is what makes "one row per change" true of two taps at once,
 * and what stops a withdrawal racing an agreement from leaving the second
 * switch on alone.
 *
 * The time is taken once the lock is held, and is the same on both rows: taken
 * before, two changes that waited for each other could be stored in the wrong
 * order. An account erased while this waited is refused, or a consent would be
 * recorded for somebody who is gone, in a table nothing deletes from.
 */
async function changeConsent(
    userId: string,
    client: ConsentClient,
    next: (before: AiConsentRow | null, now: Date) => ConsentColumns,
): Promise<AiConsentState> {
    return prisma.$transaction(async (tx) => {
        refuseErasedAccount(await lockUserRowForWrite(tx, userId), userId);
        const now = new Date();
        const before = await tx.user.findUnique({ where: { id: userId }, select: AI_CONSENT_SELECT });
        const data = next(before, now);
        const after = await tx.user.update({ where: { id: userId }, data, select: AI_CONSENT_SELECT });
        const changes = [
            ...changeOf(
                'AI',
                { at: before?.aiConsentAt, version: before?.aiConsentVersion },
                { at: after.aiConsentAt, version: after.aiConsentVersion },
            ),
            ...changeOf(
                'EXTRA_DATA',
                { at: before?.aiExtraDataConsentAt, version: before?.aiExtraDataConsentVersion },
                { at: after.aiExtraDataConsentAt, version: after.aiExtraDataConsentVersion },
            ),
        ];
        if (changes.length > 0) {
            await tx.aiConsentEvent.createMany({ data: changes.map((c) => ({ ...c, userId, client, createdAt: now })) });
        }
        return aiConsentState(after);
    });
}

/** The second switch on, keeping the first time under the same version. */
function extraDataOn(before: AiConsentRow | null, now: Date): ConsentColumns {
    return before?.aiExtraDataConsentAt != null && before.aiExtraDataConsentVersion === AI_CONSENT_VERSION
        ? {}
        : { aiExtraDataConsentAt: now, aiExtraDataConsentVersion: AI_CONSENT_VERSION };
}

/**
 * Record agreement to the current wording. Idempotent: agreeing again to the
 * SAME version keeps the first time, because the timestamp is the record of
 * when the person agreed, not of the latest click.
 *
 * `extraData` is REQUIRED and is the whole answer about the second switch:
 * true turns it on, anything else turns it off. Turning the first switch on
 * again therefore never revives a second switch from an earlier agreement.
 */
export async function recordAiConsent(
    userId: string,
    opts: { extraData: boolean; client: ConsentClient },
): Promise<AiConsentState> {
    return changeConsent(userId, opts.client, (before, now) => ({
        ...(hasCurrentAiConsent(before) ? {} : { aiConsentAt: now, aiConsentVersion: AI_CONSENT_VERSION }),
        ...(opts.extraData === true ? extraDataOn(before, now) : EXTRA_OFF),
    }));
}

/**
 * Turn the second switch on. Refused, with the same 403 the AI routes give,
 * unless the first is current: the second means nothing on its own.
 */
export async function recordExtraDataConsent(userId: string, client: ConsentClient): Promise<AiConsentState> {
    await assertAiConsent(userId);
    // Asked again under the lock: a withdrawal may have landed in between.
    return changeConsent(userId, client, (before, now) =>
        hasCurrentAiConsent(before) ? extraDataOn(before, now) : {},
    );
}

/** Turn the second switch off. Never refused to a signed-in person who is not suspended. */
export async function withdrawExtraDataConsent(userId: string, client: ConsentClient): Promise<AiConsentState> {
    return changeConsent(userId, client, () => EXTRA_OFF);
}

/**
 * Withdraw both. AI features stop for this person on their next request. The
 * voice agreement goes too (`./voice-consent`): it is only of use together with
 * this one, and left in place it would come back on its own with the next
 * agreement.
 */
export async function withdrawAiConsent(userId: string, client: ConsentClient): Promise<AiConsentState> {
    return changeConsent(userId, client, () => ALL_OFF);
}
