/**
 * Which mutations the deletion freeze does NOT cover (#1655, narrowed P11.9).
 *
 * The owner's ruling is "no new content" during the 30-day grace period, and
 * the freeze promise in `privacy.deleteRequest` is that the account "stops
 * being visible to other farms straight away". So the question for every
 * exemption is: can somebody ELSE see what this write produces?
 *
 * ## `/api/auth/` — a PREFIX, because every route there is session lifecycle
 *
 * Getting in, getting out, proving who you are, rotating a password, the four
 * native sign-in POSTs. None of it is content anybody else reads, and a
 * forgotten opt-out would strand a person inside the freeze with no way out.
 *
 * ## `/api/account/` — an EXPLICIT LIST, because two routes there ARE content
 *
 * This used to be a prefix as well, which exempted `PATCH /api/account/profile`
 * (the display name) and `POST /api/account/avatar` (the photo) — both shown
 * to other people. A person who had asked to be deleted could keep changing
 * the name and face other farms see, while the notice told them the account
 * had stopped being visible. Those two are now frozen; everything listed below
 * is either the way out, credential/session lifecycle, a private setting only
 * the person reads, or REMOVING the person's own data (which can only shrink
 * what is held about them).
 *
 * `tests/guards/privacy-notice-freeze-is-enforced.test.ts` derives every
 * mutation under `src/app/api/account/` from the filesystem and requires each
 * one to be classified — exempt here, or named there as frozen — so a new
 * account route fails CI until somebody decides which it is.
 *
 * Pure and dependency-free so that guard can import it without loading the
 * API wrapper's module graph.
 */

/** Session lifecycle — every route under it. Trailing slash deliberate. */
export const DELETION_FREEZE_EXEMPT_PREFIXES = ['/api/auth/'] as const;

/**
 * `[path, methods]`. `path` matches itself and anything beneath it
 * (`/api/account/passkeys` covers `/api/account/passkeys/{id}`), never a
 * sibling that merely starts with the same characters.
 */
export const DELETION_FREEZE_EXEMPT_ACCOUNT_ROUTES: ReadonlyArray<
    readonly [path: string, methods: readonly string[]]
> = [
    // The way out (cancel) and asking again (idempotent).
    ['/api/account/deletion', ['POST', 'DELETE']],
    // Handing a farm over before the erasure (owner decision 2026-12-22). Already
    // covered by the line above (it matches sub-paths); listed so the decision
    // is written down: it only gives control away, and it is the one fix for a
    // farm being left ownerless, so a person who skipped it can still do it
    // during the 30 days.
    ['/api/account/deletion/handover', ['POST']],
    // The same for an organisation's only administrator (#3797).
    ['/api/account/deletion/org-handover', ['POST']],
    // «Моите устройства» — signing a lost device out is lifecycle.
    ['/api/account/sessions', ['DELETE']],
    // This browser's own alerts: linking them to the current session, and
    // switching them on or off. Nobody else reads any of it.
    ['/api/account/push-device', ['POST', 'PUT', 'DELETE']],
    // Credential lifecycle: add / remove a passkey, and its challenge.
    ['/api/account/passkeys', ['POST', 'DELETE']],
    // Private settings, read by nobody but the person.
    ['/api/account/language', ['PUT']],
    ['/api/account/bottom-tabs', ['PUT']],
    ['/api/account/channel-digest', ['PUT']],
    ['/api/account/epord-reminder', ['PUT']],
    // Turning it off only shrinks what the other person is shown.
    ['/api/account/read-receipts', ['PUT']],
    ['/api/account/notification-preferences', ['PUT']],
    // AI-processing consent (owner ruling 2026-12-21): a private setting, and
    // WITHDRAWING it must never be refused — it is a way out of a data flow.
    ['/api/account/ai-consent', ['POST', 'DELETE']],
    ['/api/account/ai-consent/extra-data', ['POST', 'DELETE']],
    ['/api/account/voice-consent', ['POST', 'DELETE']],
    // The assistant's private memory and history: forget / correct.
    ['/api/account/assistant-conversations', ['DELETE']],
    ['/api/account/assistant-memory', ['DELETE', 'PATCH']],
    // REMOVING the photo only shrinks what others see. Uploading one (POST)
    // is deliberately absent.
    ['/api/account/avatar', ['DELETE']],
];

/**
 * The three farm second-factor steps a REQUIRED policy demands before anything
 * else works: presenting a code, and enrolling one (#3792, item 16).
 *
 * A person asks for deletion, signs back in to cancel or hand a farm over, and
 * that farm requires a factor: `DELETE /api/account/deletion` and the handover
 * both refuse `MFA_REQUIRED` until the code is presented, and presenting it is
 * a POST under `/api/t/{slug}/`, which the freeze refused with
 * `ACCOUNT_DELETION_PENDING`. So nobody in that state could ever cancel.
 *
 * ANCHORED to exactly these three, POST only, one segment for the slug. Not a
 * prefix on `/security/mfa/`: the farm's policy (`PUT …/mfa/policy`) and
 * removing an enrolment (`DELETE …/mfa/enroll`) change the farm or weaken the
 * account, and stay frozen.
 */
export const DELETION_FREEZE_EXEMPT_SECOND_FACTOR = /^\/api\/t\/[^/]+\/security\/mfa\/(?:challenge\/verify|enroll\/start|enroll\/verify)$/;

export function isDeletionFreezeExempt(route: string, method: string): boolean {
    if (DELETION_FREEZE_EXEMPT_PREFIXES.some((p) => route.startsWith(p))) return true;
    const m = method.toUpperCase();
    if (m === 'POST' && DELETION_FREEZE_EXEMPT_SECOND_FACTOR.test(route)) return true;
    return DELETION_FREEZE_EXEMPT_ACCOUNT_ROUTES.some(
        ([path, methods]) =>
            (route === path || route.startsWith(`${path}/`)) && methods.includes(m),
    );
}
