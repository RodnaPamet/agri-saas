/**
 * "This person has agreed to AI features", remembered for the page's lifetime
 * so a second feature does not re-fetch the consent state.
 *
 * It lives apart from the consent screen (`components/ai/ai-consent.tsx`) so
 * the API client can clear it without importing React: the server refusing for
 * lack of consent is the authority, whatever this page remembers (#3819).
 * `parseApiError` in `@/lib/api-client` is the one place that reports a
 * refusal, so every surface that reads errors through it asks again on the
 * next press.
 */
const CONSENT_REFUSALS: readonly string[] = ['AI_CONSENT_REQUIRED', 'AI_EXTRA_DATA_CONSENT_REQUIRED'];

let agreedThisPage = false;

export function hasAgreedToAiThisPage(): boolean {
    return agreedThisPage;
}

export function rememberAiConsentThisPage(): void {
    agreedThisPage = true;
}

/**
 * Forget the in-page memo. Called after a WITHDRAWAL, so the next AI feature
 * on the same page asks again instead of trusting a stale "agreed". Also the
 * test seam.
 */
export function forgetAiConsentThisPage(): void {
    agreedThisPage = false;
}

/** Clear the memo when `code` is the server refusing for lack of AI consent. */
export function noteAiConsentRefusal(code: string): void {
    if (CONSENT_REFUSALS.includes(code)) forgetAiConsentThisPage();
}
