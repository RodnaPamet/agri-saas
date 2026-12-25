/**
 * Which addresses the assistant's panel will open (#3903): every page of the
 * app, and nothing that leads off this site or into another farm.
 */
import { pageHref, pagesOf } from '@/components/assistant/open-target';
import { NO_ANSWER_YET, type AssistantScreen } from '@/components/assistant/stream-client';
import { PAGE_ROUTE_TEMPLATES } from '@/lib/assistant/generated/page-routes';
import { ASSISTANT_SCREENS, screenAction } from '@/lib/assistant/screens';

const FARM = '/t/[tenantSlug]';
const addressOf = (template: string) => template.replace(/\[[^\]]+\]/g, 'clx0-A_1');

const farmPages = PAGE_ROUTE_TEMPLATES.filter((t) => t.startsWith(`${FARM}/`)).map((t) => addressOf(t.slice(FARM.length)));
/** All but the front page, which no screen is. */
const otherPages = PAGE_ROUTE_TEMPLATES.filter((t) => !t.startsWith('/t/') && t !== '/').map(addressOf);

const screenAt = (web: string, over: Partial<AssistantScreen> = {}): AssistantScreen => ({
    key: 'x',
    label: web,
    params: {},
    web,
    mode: 'tap',
    ...over,
});

describe('pageHref', () => {
    it('opens every page of the farm inside this farm', () => {
        expect(farmPages.length).toBeGreaterThan(50);
        expect(farmPages.map((page) => pageHref(page, 'acme'))).toEqual(farmPages.map((page) => `/t/acme${page}`));
        // The same words outside a farm are not these pages.
        expect(farmPages.filter((page) => pageHref(`/t/other${page}`, 'acme', true) !== null)).toEqual([]);
    });

    it('opens every page outside the farms as it is', () => {
        expect(otherPages.length).toBeGreaterThan(20);
        expect(otherPages.map((page) => pageHref(page, 'acme', true))).toEqual(otherPages);
    });

    it('opens every screen the server can name', () => {
        const refused = ASSISTANT_SCREENS.map(({ key }) => screenAction(key).web ?? key).filter((web) => {
            const inside = web.startsWith(`${FARM}/`);
            return pageHref(addressOf(inside ? web.slice(FARM.length) : web), 'acme', !inside) === null;
        });
        expect(ASSISTANT_SCREENS.length).toBeGreaterThan(20);
        expect(refused).toEqual([]);
    });

    it('keeps the filters as the server wrote them', () => {
        const filters = new URLSearchParams({ status: 'OPEN,BLOCKED', incurredOn: '2026-12-01|2026-12-24', crop: 'пшеница' });
        expect(pageHref(`/journal?${filters}`, 'acme')).toBe(`/t/acme/journal?${filters}`);
    });

    it.each([
        ['another host', 'https://evil.example/journal'],
        ['a host after two slashes', '//evil.example/journal'],
        ['two slashes inside', '/journal//evil.example'],
        ['a backslash host', '/\\evil.example'],
        ['a backslash inside', '/journal\\..\\x'],
        ['a script', 'javascript:alert(1)'],
        ['a script after a slash', '/javascript:alert(1)'],
        ['data', 'data:text/html,x'],
        ['another farm', '/t/other/journal'],
        ['another farm by dots', '/../other/journal'],
        ['dots inside', '/journal/../../other'],
        ['encoded dots', '/%2e%2e/other/journal'],
        ['encoded slash', '/journal%2f..%2fother'],
        ['an encoded backslash', '/%5cevil.example'],
        ['an encoded record', '/journal/%61bc'],
        ['an address of the server', '/api/account/export'],
        ['a page there is not', '/nope'],
        ['a page too deep', '/journal/a/b/c'],
        ['a hash', '/journal#x'],
        ['a hash after the filters', '/journal?a=b#x'],
        ['markup in a filter', '/journal?a=<script>'],
        ['a second question mark', '/journal?a=b?c'],
        ['a space', '/journal /x'],
        ['a tab inside', '/jour\tnal'],
        ['a new line at the end', '/journal\n'],
        ['a new line in front', '\n/journal'],
        ['a zero', '/journal\0'],
        ['letters that only look right', '/jоurnal'],
        ['a slash at the end', '/journal/'],
        ['no slash in front', 'journal'],
        ['a sign-in before the host', '/@evil.example'],
        ['nothing', ''],
        ['the root', '/'],
        ['no text at all', undefined as unknown as string],
    ])('does not open %s', (_what, address) => {
        expect(pageHref(address, 'acme')).toBeNull();
        expect(pageHref(address, 'acme', true)).toBeNull();
    });

    it('does not take a page of the farm for one outside it, or the other way round', () => {
        expect(pageHref('/journal', 'acme', true)).toBeNull();
        expect(pageHref('/account/security', 'acme')).toBeNull();
        // Outside the farms there is no way into one, this one too.
        expect(pageHref('/t/acme/journal', 'acme', true)).toBeNull();
    });
});

describe('pagesOf', () => {
    it('offers each page once, and leaves out what cannot be opened', () => {
        const answer = {
            ...NO_ANSWER_YET,
            open: screenAt('/journal'),
            choices: [screenAt('/journal?status=OPEN'), screenAt('/account/security', { outsideFarm: true }), screenAt('//evil.example')],
            links: [
                { route: '/journal', label: 'again' },
                { route: '/farm-tasks/abc', label: 'a task' },
                { route: 'https://evil.example', label: 'no' },
            ],
        };
        expect(pagesOf(answer, 'acme')).toEqual([
            { href: '/t/acme/journal', label: '/journal' },
            { href: '/t/acme/journal?status=OPEN', label: '/journal?status=OPEN' },
            { href: '/account/security', label: '/account/security' },
            { href: '/t/acme/farm-tasks/abc', label: 'a task' },
        ]);
    });
});
