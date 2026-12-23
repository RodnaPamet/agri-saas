/**
 * Where an account goes to settle what it owes before it can make a farm, each
 * returning to the wizard. Keyed by the code the farm route refuses with.
 */
export const HOLD_PAGES = {
    ACCESS_KEY_REQUIRED: '/access-key?next=%2Fstart',
    TERMS_ACCEPTANCE_REQUIRED: '/accept-terms?next=%2Fstart',
    AGE_CONFIRMATION_REQUIRED: '/confirm-age?next=%2Fstart',
} as const;

/** The page for a refusal code, or null when it is not a hold. */
export function holdPageFor(code: string | undefined): string | null {
    return code && Object.hasOwn(HOLD_PAGES, code) ? HOLD_PAGES[code as keyof typeof HOLD_PAGES] : null;
}
