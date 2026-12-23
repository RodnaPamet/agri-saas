/**
 * Is the email and password form shown on the login page? Read from the
 * process on every call: flipping it needs a container recreate, no rebuild.
 */
export function credentialsFormHidden(): boolean {
    return process.env.AUTH_CREDENTIALS_UI_HIDDEN === '1';
}
