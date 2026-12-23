import { codedForbidden } from '@/lib/errors/types';

/**
 * Is this deployment «Google and Apple only»? (owner ruling 2026-12-23, OD71)
 *
 * `AUTH_CREDENTIALS_UI_HIDDEN=1` began as a flag about the login page: hide the
 * password form. A person could still MAKE a password account in that mode, and
 * then had nowhere to type the password. So the same flag now also closes every
 * door that gives an account a password. Unset, passwords work as they always
 * did: self-hosted installs and the E2E suite have no other way in.
 *
 * What it does not touch: the credentials provider itself, changing a password
 * an account already has, and passkeys.
 *
 * Read per call, like `/api/auth/ui-config`, so an env edit and a container
 * recreate is the whole switch.
 */
export function passwordAccountsClosed(): boolean {
    return process.env.AUTH_CREDENTIALS_UI_HIDDEN === '1';
}

/** Where a page that only makes sense with passwords sends people instead. */
export const PASSWORDS_CLOSED_LOGIN_URL = '/login?passwords=closed';

/**
 * Refuse to give an account a password while they are closed.
 *
 * Call it before reading anything the caller sent: the answer is about the
 * deployment and must be the same for every address.
 */
export function assertPasswordAccountsOpen(): void {
    if (passwordAccountsClosed()) {
        throw codedForbidden(
            'PASSWORD_ACCOUNTS_CLOSED',
            'Accounts here use Google or Apple, not a password.',
        );
    }
}
