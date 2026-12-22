/**
 * #3081 — the fetch's outcome file and the sanitiser that guards what a
 * refused login may write into a log.
 */
import {
    SITE_MESSAGE_MAX,
    parseFetchStatus,
    sanitiseSiteMessage,
} from '@/lib/market/zarnoborsa-fetch-status';

const EMAIL = 'Farmer.Ivan@example.bg';
const PASSWORD = 's3cr3t-Pa55';

describe('sanitiseSiteMessage', () => {
    it('keeps a plain sentence, without markup', () => {
        expect(
            sanitiseSiteMessage('<div class="alert"><b>Грешен</b> имейл или&nbsp;парола</div>'),
        ).toBe('Грешен имейл или парола');
    });

    it('removes the submitted email and password wherever they are echoed, any case', () => {
        const out = sanitiseSiteMessage(
            `No account for ${EMAIL.toLowerCase()} (password ${PASSWORD} rejected)`,
            [EMAIL, PASSWORD],
        );
        expect(out).not.toMatch(/ivan/i);
        expect(out).not.toContain(PASSWORD);
        expect(out).toContain('[redacted]');
    });

    it('removes any address-shaped text and any token-shaped run', () => {
        const out = sanitiseSiteMessage(
            'contact other.person@mail.com sid=AbCdEf0123456789AbCdEf0123456789 now',
        );
        // `=` is a token character (base64 padding), so `sid=` goes with its value:
        // over-redaction is the safe direction for a log line.
        expect(out).toBe('contact [redacted] [redacted] now');
    });

    it('drops scripts and styles, not just their tags', () => {
        expect(sanitiseSiteMessage('<script>var t="x"</script><style>p{}</style>Отказ')).toBe('Отказ');
    });

    it('is bounded', () => {
        const out = sanitiseSiteMessage('дума '.repeat(200)) ?? '';
        expect(out.length).toBeLessThanOrEqual(SITE_MESSAGE_MAX);
        expect(out.endsWith('…')).toBe(true);
    });

    it('answers null for nothing readable, never an empty string', () => {
        expect(sanitiseSiteMessage('')).toBeNull();
        expect(sanitiseSiteMessage(null)).toBeNull();
        expect(sanitiseSiteMessage('<div>  </div>')).toBeNull();
    });
});

describe('parseFetchStatus', () => {
    it('reads a refusal and an ok', () => {
        expect(
            parseFetchStatus(
                JSON.stringify({
                    at: '2026-12-21T12:10:00Z',
                    outcome: 'login_refused',
                    loginStatus: 200,
                    siteMessage: null,
                }),
            ),
        ).toEqual({
            at: '2026-12-21T12:10:00Z',
            outcome: 'login_refused',
            loginStatus: 200,
            siteMessage: null,
        });
        expect(parseFetchStatus('{"at":"2026-12-21T12:10:00Z","outcome":"ok"}')).toEqual({
            at: '2026-12-21T12:10:00Z',
            outcome: 'ok',
        });
    });

    it('refuses anything malformed rather than guessing', () => {
        for (const raw of [
            'nope',
            'null',
            '{"outcome":"login_refused"}',
            '{"at":"later","outcome":"login_refused"}',
            '{"at":"2026-12-21T12:10:00Z","outcome":"paywall"}',
        ]) {
            expect(parseFetchStatus(raw)).toBeNull();
        }
    });
});

describe('sanitiseSiteMessage — markup cannot survive (CodeQL #561/#562)', () => {
    it('drops a script whose end tag carries whitespace', () => {
        expect(sanitiseSiteMessage('<script>steal()</script >Грешен вход')).toBe('Грешен вход');
    });

    it('decodes entities in ONE pass, never double-unescaping', () => {
        // `&amp;lt;` is the text «&lt;», not a «<».
        expect(sanitiseSiteMessage('a &amp;lt;b&amp;gt; c')).toBe('a &lt;b&gt; c');
    });

    it('lets no angle bracket through, decoded or not', () => {
        const out = sanitiseSiteMessage('&lt;img src=x onerror=alert(1)&gt; Грешка') ?? '';
        expect(out).not.toMatch(/[<>]/);
        expect(out).toContain('Грешка');
    });
});
