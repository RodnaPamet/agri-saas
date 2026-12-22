/** Shown in place of a stored value. In a module of its own because the admin
 *  form is a client component and must not import the encryption helpers. */
export const SSO_SECRET_MASK = '••••••••';

/** The configuration keys an API response masks. */
export const SSO_MASKED_KEYS = ['clientSecret', 'certificate', 'privateKey'] as const;
