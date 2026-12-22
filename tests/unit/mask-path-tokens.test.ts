/**
 * A bearer token carried in a path reaches no log line and no error report.
 */
import { NextRequest, NextResponse } from 'next/server';
import { maskPathTokens, maskEventPathTokens } from '@/lib/observability/mask-path-tokens';
import { getRequestContext } from '@/lib/observability';
import { withApiErrorHandling } from '@/lib/errors/api';

const TOKEN = 'Zx9_example-link-value';

describe('maskPathTokens', () => {
    it.each([
        `/invite/${TOKEN}`,
        `/invite/org/${TOKEN}?error=INVITE_EXPIRED`,
        `/api/invites/${TOKEN}`,
        `/api/invites/${TOKEN}/accept-redirect`,
        `/api/org/invite/${TOKEN}/start-signin`,
        `/api/public/index-tiles/${TOKEN}/12/3/4.png`,
        `https://app.example.test/invite/${TOKEN}#x`,
        `/login?callbackUrl=${encodeURIComponent(`/invite/org/${TOKEN}`)}&x=1`,
        `GET /api/invites/${TOKEN}`,
    ])('masks %s', (url) => {
        const masked = maskPathTokens(url);
        expect(masked).not.toContain(TOKEN);
        expect(masked).toContain(':token');
        expect(maskPathTokens(masked)).toBe(masked);
    });

    it('keeps the rest of the path', () => {
        expect(maskPathTokens(`/api/invites/${TOKEN}/accept-redirect`))
            .toBe('/api/invites/:token/accept-redirect');
        expect(maskPathTokens(`/invite/org/${TOKEN}?error=X`)).toBe('/invite/org/:token?error=X');
    });

    it.each([
        '/api/t/farm/admin/invites/cm123',
        '/api/t/farm/admin/invites/bulk/delete',
        '/api/org/acme/invites/cm123',
        '/t/farm/invite-farmer',
        '/api/t/farm/journal',
    ])('leaves %s readable', (path) => {
        expect(maskPathTokens(path)).toBe(path);
    });
});

it('masks every path-bearing part of an error report', () => {
    const event = maskEventPathTokens({
        transaction: `GET /api/invites/${TOKEN}`,
        request: { url: `https://app.example.test/invite/${TOKEN}` },
        breadcrumbs: [{ data: { from: `/invite/${TOKEN}`, to: '/login', status: 200 } }],
        spans: [{ description: `GET /api/invites/${TOKEN}`, data: { 'http.url': `/invite/${TOKEN}` } }],
        contexts: { trace: { data: { 'http.target': `/invite/${TOKEN}` } } },
    });
    expect(JSON.stringify(event)).not.toContain(TOKEN);
    expect(event.breadcrumbs![0].data!.status).toBe(200);
});

it('the request context every log line inherits carries the masked route', async () => {
    let route: string | undefined;
    const GET = withApiErrorHandling(async () => {
        route = getRequestContext()?.route;
        return NextResponse.json({ ok: true });
    });
    await GET(new NextRequest(`https://app.example.test/api/invites/${TOKEN}`), {});
    expect(route).toBe('/api/invites/:token');
});
