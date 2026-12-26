/**
 * `/terms` names the provider from the privacy page's variables (#3845).
 *
 * Launch step 0 requires the Terms to name «Агрент ООД». The page used to
 * read only `DSA_CONTACT_EMAIL`, so setting `PRIVACY_CONTROLLER_*` and
 * recreating the container left «Who you are agreeing with» naming nobody.
 * This renders the real page under both configurations, with the real
 * catalogue, so a name that never reaches the markup fails here.
 */
import * as fs from 'fs';
import * as path from 'path';

const en = JSON.parse(
    fs.readFileSync(path.join(process.cwd(), 'messages/en/app.json'), 'utf8'),
) as { terms: Record<string, string> };

async function renderTerms(env: Record<string, string | undefined>): Promise<string> {
    jest.resetModules();
    jest.doMock('next-intl/server', () => ({
        getTranslations: async () => (key: string, params?: Record<string, string>) => {
            const value = en.terms[key];
            if (value === undefined) throw new Error(`missing key: terms.${key}`);
            return value.replace(/\{(\w+)\}/g, (_m, p: string) => params?.[p] ?? `{${p}}`);
        },
    }));
    jest.doMock('@/env', () => ({ env }));
    const mod = await import('@/app/terms/page');
    const { renderToStaticMarkup } = await import('react-dom/server');
    return renderToStaticMarkup((await mod.default()) as React.ReactElement);
}

describe('/terms names the provider', () => {
    it('renders the configured name, address and phone in «Who you are agreeing with»', async () => {
        const html = await renderTerms({
            PRIVACY_CONTROLLER_NAME: 'Example Provider OOD',
            PRIVACY_CONTROLLER_ADDRESS: '1 Example Street, Sofia',
            PRIVACY_CONTROLLER_PHONE: '+359 2 000 0000',
        });
        const who = html.slice(html.indexOf(en.terms.whoTitle), html.indexOf(en.terms.serviceTitle));
        expect(who).toContain('Example Provider OOD');
        expect(who).toContain('1 Example Street, Sofia');
        expect(who).toContain('+359 2 000 0000');
        expect(who).toContain('Example Provider OOD provides the service');
        // The generic sentence is replaced, not shown beside the name.
        expect(who).not.toContain(en.terms.whoBody);
    });

    it('keeps the generic sentence when nothing is configured', async () => {
        const html = await renderTerms({});
        const who = html.slice(html.indexOf(en.terms.whoTitle), html.indexOf(en.terms.serviceTitle));
        expect(who).toContain(en.terms.whoBody);
        expect(who).not.toContain('provides the service');
    });
});
