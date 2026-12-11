/**
 * The DOMAIN of an invited address, and never the address itself — owner
 * ruling 2026-12-11 (#3464 for the farm invite, #3490 for the org one).
 *
 * ## Why this is a module and not two inline expressions
 *
 * Both invite pages are PUBLIC: anyone holding the token sees them, and a
 * token gets forwarded. Printing the full address would tell a stranger who
 * was invited, while the domain is enough for the reader to recognise which
 * of their own mailboxes was meant — so what is disclosed is a provider
 * rather than a person. The refusal's audit row draws the identical line for
 * the identical reason.
 *
 * That makes this a DISCLOSURE rule rather than string formatting, and the
 * rule has two consumers. A second spelling is how one of them comes to be
 * relaxed — #1664 is this repo's instance, where two spellings of one block
 * check made the divergence a disclosure instead of a wrong sentence. The
 * farm invite shipped the expression inline in #3491; the org twin is what
 * turned one expression into a pair, so it moved here in the same change.
 *
 * Null when the address has no `@`: not expected, and a preview must not
 * throw on a malformed stored value.
 */
export function invitedDomainOf(email: string): string | null {
    const at = email.lastIndexOf('@');
    if (at < 0) return null;
    const domain = email.slice(at + 1).trim().toLowerCase();
    return domain.length > 0 ? domain : null;
}
