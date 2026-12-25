/**
 * The page a question is asked from (#3903). Held to the server's own schema,
 * because it refuses the whole question for one value it does not accept.
 */
import { OPEN_RECORD_ROUTES } from '@/app-layer/ai/assistant/open-record';
import { PageContextSchema, PARCEL_DETAIL_ROUTE } from '@/app-layer/schemas/assistant';
import { pageContextOf, SENT_FILTERS } from '@/components/assistant/page-context';
import { PAGE_ROUTE_TEMPLATES } from '@/lib/assistant/generated/page-routes';

const search = (query = '') => new URLSearchParams(query);

/** An address of the page: every variable segment filled in. */
const addressOf = (template: string) => template.replace(/\[[^\]]+\]/g, 'clx0-A_1');

describe('pageContextOf', () => {
    it('finds every page of the app back from its address', () => {
        const found = PAGE_ROUTE_TEMPLATES.map((t) => pageContextOf(addressOf(t), search())?.route);
        expect(found).toEqual([...PAGE_ROUTE_TEMPLATES]);
    });

    it('takes the fixed segment before the variable one', () => {
        // The two templates that both fit, so the list above is not passing by luck.
        expect(PAGE_ROUTE_TEMPLATES).toEqual(
            expect.arrayContaining(['/t/[tenantSlug]/assets/new', '/t/[tenantSlug]/assets/[id]']),
        );
        expect(pageContextOf('/t/acme/assets/new', search())?.route).toBe('/t/[tenantSlug]/assets/new');
        expect(pageContextOf('/t/acme/assets/new1', search())?.route).toBe('/t/[tenantSlug]/assets/[id]');
    });

    it('names no page for an address the app does not serve', () => {
        for (const path of ['/t/acme/nope', '/t/acme/assets/a/b/c', '/t//journal', '']) {
            expect(pageContextOf(path, search())).toBeUndefined();
        }
    });

    it('sends the allowed filters and nothing else', () => {
        const all = SENT_FILTERS.map((key) => `${key}=A,B`).join('&');
        const context = pageContextOf(
            '/t/acme/journal',
            search(`${all}&q=diesel&assigneeUserId=u1&occurredFrom=2026-01-01&listing=x`),
        );
        expect(context).toEqual({
            route: '/t/[tenantSlug]/journal',
            filters: Object.fromEntries(SENT_FILTERS.map((key) => [key, 'A,B'])),
        });
        expect(SENT_FILTERS).not.toEqual(expect.arrayContaining(['q']));
    });

    it('drops a filter the server would refuse, and keeps the rest', () => {
        const refused = ['пшеница', 'two words', '', '<b>', 'x'.repeat(65)];
        for (const value of refused) {
            const query = search();
            query.set('status', 'OPEN');
            query.set('crop', value);
            expect(pageContextOf('/t/acme/journal', query)?.filters).toEqual({ status: 'OPEN' });
            // The value really is one the server refuses.
            expect(
                PageContextSchema.safeParse({ route: '/t/[tenantSlug]/journal', filters: { crop: value } }).success,
            ).toBe(false);
        }
    });

    it('names the record on the three pages the server reads it from, and on no other', () => {
        const recordRoutes = [...OPEN_RECORD_ROUTES, PARCEL_DETAIL_ROUTE];
        const naming = PAGE_ROUTE_TEMPLATES.filter((t) => pageContextOf(addressOf(t), search())?.selectedIds);
        expect(naming.sort()).toEqual(recordRoutes.sort());
        expect(pageContextOf('/t/acme/farm-tasks/clx1', search())?.selectedIds).toEqual(['clx1']);
    });

    it('drops an id the server would refuse, and still names the page', () => {
        expect(pageContextOf('/t/acme/journal/%D0%B7%D0%B0%D0%BF%D0%B8%D1%81', search())).toEqual({
            route: '/t/[tenantSlug]/journal/[id]',
        });
    });

    it('the server takes every page with every filter a person can put in the address', () => {
        const values = ['OPEN', 'a,b', '2026-10-31', 'пшеница', 'a b', '', '${x}', 'x'.repeat(200)];
        for (const template of PAGE_ROUTE_TEMPLATES) {
            for (const value of values) {
                const query = search();
                for (const key of [...SENT_FILTERS, 'q', 'UPPER', 'a b']) query.set(key, value);
                const context = pageContextOf(addressOf(template), query);
                expect(PageContextSchema.safeParse(context).success).toBe(true);
            }
        }
    });
});
