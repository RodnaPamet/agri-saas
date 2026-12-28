/**
 * The link a message should carry a card for (#4079): the first https address
 * in its words, as on the iPhone. The server fetches the page once and keeps
 * its title; which addresses it will fetch is its own rule, not this one's.
 *
 * The server refuses the WHOLE message when `linkUrl` is not a valid https
 * address, so anything doubtful here is no link rather than a guess: a card is
 * never worth losing the message over. An address written without `https://`
 * stays words, because we would be inventing the scheme.
 */

/** `httpsUrl()` in `@/lib/schemas/url`. */
const MAX_LENGTH = 2000;

/**
 * The host ends at a comma, a semicolon or a bracket even with no space after
 * it («example.bg,виж»); a path may hold them. Quotes end both.
 */
const CANDIDATE = /https:\/\/[^\s<>"«»“”„/?#,;()[\]{}]+(?:[/?#][^\s<>"«»“”„]*)?/gi;

/** A name with a dot, so not `localhost` and not a bare IP. Cyrillic names are already `xn--…` here. */
const NAMED_HOST = /^(?:[a-z0-9-]+\.)+[a-z][a-z0-9-]*$/;

const OPENER: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

const count = (text: string, char: string) => text.split(char).length - 1;

/** Drop the punctuation of the sentence around the address, never a bracket the address itself opened. */
function withoutTrailingPunctuation(text: string): string {
    let end = text;
    for (;;) {
        const last = end.at(-1) ?? '';
        const opener = OPENER[last];
        const stray = opener ? count(end, last) > count(end, opener) : /[.,;:!?'’‘…]/.test(last);
        if (!stray) return end;
        end = end.slice(0, -1);
    }
}

export function firstHttpsLink(text: string): string | null {
    for (const [found] of text.matchAll(CANDIDATE)) {
        let url: URL;
        try {
            url = new URL(withoutTrailingPunctuation(found));
        } catch {
            continue;
        }
        // A name and password in an address is how one site is dressed as another.
        if (url.username || url.password) continue;
        if (!NAMED_HOST.test(url.hostname)) continue;
        if (url.href.length > MAX_LENGTH) continue;
        return url.href;
    }
    return null;
}
