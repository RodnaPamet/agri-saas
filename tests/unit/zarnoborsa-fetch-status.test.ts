/**
 * The fetch's outcome file (#3081): a refused login is recorded as an HTTP
 * status and ONE word from a closed set — never the site's own text, which may
 * echo the submitted credentials in any encoding.
 */
import {
    LOGIN_REFUSAL_CATEGORIES,
    classifyLoginRefusal,
    parseFetchStatus,
} from '@/lib/market/zarnoborsa-fetch-status';

describe('classifyLoginRefusal', () => {
    it('reads a wrong password as credentials_rejected', () => {
        expect(classifyLoginRefusal(200, ['Грешен имейл или парола'])).toBe('credentials_rejected');
        expect(classifyLoginRefusal(200, [null, 'Invalid email or password'])).toBe('credentials_rejected');
    });

    it('reads an expired subscription as account_or_subscription', () => {
        expect(classifyLoginRefusal(200, ['Абонаментът Ви е изтекъл'])).toBe('account_or_subscription');
    });

    it('prefers blocked_or_captcha, because a rate limit says nothing about the password', () => {
        expect(classifyLoginRefusal(200, ['Твърде много опити. Грешна парола.'])).toBe('blocked_or_captcha');
        expect(classifyLoginRefusal(200, ['Моля, потвърдете, че не сте робот (captcha)'])).toBe('blocked_or_captcha');
        expect(classifyLoginRefusal(429, [])).toBe('blocked_or_captcha');
        expect(classifyLoginRefusal(403, ['anything'])).toBe('blocked_or_captcha');
    });

    it('ignores a body that is the whole login PAGE: its labels and scripts say nothing about the refusal', () => {
        const page = '<html><body><form id="loginForm"><label>Имейл</label><label>Парола</label>'
            + '<input name="password"></form><script src="https://www.google.com/recaptcha/api.js"></script>'
            + '</body></html>';
        // A full page with no alert: nothing to go on.
        expect(classifyLoginRefusal(200, [null, page])).toBe('unknown');
        // The same page beside an alert: the alert decides.
        expect(classifyLoginRefusal(200, ['Абонаментът Ви е изтекъл', page])).toBe('account_or_subscription');
        expect(classifyLoginRefusal(200, ['Грешен имейл или парола', page])).toBe('credentials_rejected');
        // Any text past the size of a message is a page too.
        expect(classifyLoginRefusal(200, [`грешна ${'x'.repeat(3000)}`])).toBe('unknown');
    });

    it('does not read a bare «Парола» / "password" label as a rejected password', () => {
        expect(classifyLoginRefusal(200, ['Парола'])).toBe('unknown');
        expect(classifyLoginRefusal(200, ['Password'])).toBe('unknown');
    });

    it('is unknown when nothing matches, or nothing was said', () => {
        expect(classifyLoginRefusal(200, ['Здравейте'])).toBe('unknown');
        expect(classifyLoginRefusal(200, [null, undefined])).toBe('unknown');
    });

    it('returns ONLY a word from the closed set, whatever the page echoed', () => {
        // The credentials, in the encodings that defeated the old sanitiser,
        // cannot come out: the return value is never built from the input.
        for (const echo of [
            'ivan%40abv.bg', 'p\u003cass\u003e', 'it&amp;#039;s', 'aXZhbkBhYnYuYmc=', 'ivan@abv.bg',
        ]) {
            const out = classifyLoginRefusal(200, [`Грешка за ${echo}`]);
            expect(LOGIN_REFUSAL_CATEGORIES).toContain(out);
            expect(out).not.toContain('ivan');
        }
    });
});

describe('parseFetchStatus', () => {
    const AT = '2026-12-22T03:00:00.000Z';

    it('reads the three outcomes', () => {
        expect(parseFetchStatus(JSON.stringify({ at: AT, outcome: 'ok' }))).toEqual({ at: AT, outcome: 'ok' });
        expect(parseFetchStatus(JSON.stringify({ at: AT, outcome: 'failed' }))).toEqual({ at: AT, outcome: 'failed' });
        expect(parseFetchStatus(JSON.stringify({
            at: AT, outcome: 'login_refused', loginStatus: 200, refusalCategory: 'credentials_rejected',
        }))).toEqual({
            at: AT, outcome: 'login_refused', loginStatus: 200, refusalCategory: 'credentials_rejected',
        });
    });

    it('turns a category outside the closed set into unknown, so no free text reaches a log', () => {
        const parsed = parseFetchStatus(JSON.stringify({
            at: AT, outcome: 'login_refused', refusalCategory: 'Грешна парола за ivan@abv.bg',
        }));
        expect(parsed?.refusalCategory).toBe('unknown');
        // An older file's free-text field is not carried either.
        const old = parseFetchStatus(JSON.stringify({
            at: AT, outcome: 'login_refused', siteMessage: 'ivan@abv.bg',
        }));
        expect(JSON.stringify(old)).not.toContain('ivan');
    });

    it('is null for anything malformed', () => {
        expect(parseFetchStatus('{not json')).toBeNull();
        expect(parseFetchStatus(JSON.stringify({ at: 'yesterday', outcome: 'ok' }))).toBeNull();
        expect(parseFetchStatus(JSON.stringify({ at: AT, outcome: 'maybe' }))).toBeNull();
    });
});
