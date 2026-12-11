/**
 * 'email.bounced' -> 'BOUNCED'. Null stays null, and only null.
 *
 * ## Why it is shared (#3490)
 *
 * The column holds the PROVIDER's event type and Resend's vocabulary is not
 * this API's, so both invite lists — `listPendingInvites` and
 * `listPendingOrgInvites` — map it to the token a client switches on and keep
 * the raw kind server-side, so a provider change is not a client change. It
 * lived inside `tenant-invites.ts` until the org twin needed it; a second copy
 * would be a second answer to "what does an unrecognised event mean", which is
 * precisely the question the UNKNOWN arm below exists to settle once.
 *
 * An ENUM-SHAPED STRING, not a boolean, at agrent-ios's request: a complaint is
 * not a bounce, and a client that needs to tell them apart should not need a
 * second field added to do it.
 *
 * An UNRECOGNISED kind still maps to a token rather than to null, because null
 * means "nothing has come back" — a materially different thing from "something
 * came back that we cannot name". Collapsing the two would make an unknown
 * provider event render as "still pending", which is the exact bug this field
 * exists to fix.
 *
 * The suffix after the last dot, upper-cased, and then VALIDATED rather than
 * stripped — the guard that caught the first version was right to. It began as
 * `replace(/[^A-Z0-9_]/g, '_')`, which `slug-derivation-is-converged` fails:
 * that expression DELETES a Bulgarian name rather than sanitising it —
 * measured at seven sites, «ЗК Победа» becoming `-m2x3k9`. A provider event
 * type is never a name, so it could not have mangled anything here, but the
 * guard cannot know that and this would have been the eighth site growing the
 * expression.
 *
 * Testing is also the better logic. A mangled `SOME__FAILURE` was never a
 * useful token, so an event type that is not already a clean one is simply
 * unknown — including the empty string a punctuation-only kind produces, which
 * would otherwise read as "no failure" at every truthiness check.
 */
export function inviteDeliveryToken(kind: string | null): string | null {
    if (!kind) return null;
    const suffix = kind.includes('.') ? kind.slice(kind.lastIndexOf('.') + 1) : kind;
    const token = suffix.toUpperCase();
    return /^[A-Z0-9_]+$/.test(token) ? token : 'UNKNOWN';
}
