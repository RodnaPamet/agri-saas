/**
 * How an invite token is stored and looked up — once, for both invite kinds.
 *
 * `TenantInvite.token` and `OrgInvite.token` hold `sha256:<hex>`, never the
 * emailed value, so reading the table (or a backup of it) yields no working
 * link. The digest lives in the EXISTING column rather than a second one: the
 * column is already unique and required, so nothing has to be kept in step and
 * a re-invite issued by an older image simply replaces it.
 *
 * Plain SHA-256 is enough here, as for `PasswordResetToken`: the token is 256
 * random bits, so there is nothing to guess and no need for a slow hash.
 *
 * Rows written before this shipped hold the emailed value itself. They keep
 * working until they expire (7 days) through the second lookup key below;
 * a stored digest is never accepted as if it were a token.
 */
import { createHash, randomBytes } from 'crypto';

const STORED_PREFIX = 'sha256:';

export function storedInviteToken(token: string): string {
    return STORED_PREFIX + createHash('sha256').update(token).digest('hex');
}

/** A fresh token: `token` goes in the link, `stored` goes in the row. */
export function mintInviteToken(): { token: string; stored: string } {
    const token = randomBytes(32).toString('base64url');
    return { token, stored: storedInviteToken(token) };
}

/** The `token` column values a presented link token may match. */
export function inviteTokenKeys(presented: string): string[] {
    const stored = storedInviteToken(presented);
    // A base64url token never contains ':', so this refuses nothing real.
    return presented.startsWith(STORED_PREFIX) ? [stored] : [stored, presented];
}
