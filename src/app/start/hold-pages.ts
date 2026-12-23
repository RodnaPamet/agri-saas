/**
 * Where an account goes to settle what it owes before it can make a farm. Keyed
 * by the code the farm route refuses with.
 */
const HOLD_PAGES = {
    ACCESS_KEY_REQUIRED: '/access-key',
    TERMS_ACCEPTANCE_REQUIRED: '/accept-terms',
    AGE_CONFIRMATION_REQUIRED: '/confirm-age',
} as const;

export type HoldCode = keyof typeof HOLD_PAGES;

/** The page that settles `code`, coming back to `back` afterwards. */
export function holdPage(code: HoldCode, back = '/start'): string {
    return `${HOLD_PAGES[code]}?next=${encodeURIComponent(back)}`;
}

/** The page for a refusal code, or null when it is not a hold. */
export function holdPageFor(code: string | undefined): string | null {
    return code && Object.hasOwn(HOLD_PAGES, code) ? holdPage(code as HoldCode) : null;
}
