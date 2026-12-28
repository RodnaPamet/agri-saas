/**
 * The console's channel routes (#3858): who gets in, what a body may say, and
 * that the person recorded comes from the session.
 */
import { NextRequest } from 'next/server';

const keys: string[] = [];
let ctx: Record<string, unknown>;
jest.mock('@/lib/security/permission-middleware', () => ({
    requirePermission: (key: string, handler: (...a: unknown[]) => unknown) =>
        async (req: unknown, args: { params: Promise<object> }) => {
            keys.push(key);
            return handler(req, { params: await args.params }, ctx);
        },
}));
const list = jest.fn();
const set = jest.fn();
jest.mock('@/app-layer/usecases/channel-controls', () => ({
    listChannelSettings: (...a: unknown[]) => list(...a),
    setChannelSettings: (...a: unknown[]) => set(...a),
}));

type Route = (req: NextRequest, args: { params: Promise<object> }) => Promise<Response>;
let GET: Route;
let PATCH: Route;

const URL_ = 'https://x.test/api/t/platform/admin/moderation/channels';
const read = () => GET(new NextRequest(URL_), { params: Promise.resolve({ tenantSlug: 'platform' }) });
const change = (body: string) => PATCH(
    new NextRequest(`${URL_}/c1`, { method: 'PATCH', body }),
    { params: Promise.resolve({ tenantSlug: 'platform', channelId: 'c1' }) },
);

const before = process.env.PLATFORM_TENANT_SLUG;
beforeAll(async () => {
    // Before the modules that read it once, on import.
    process.env.PLATFORM_TENANT_SLUG = 'platform';
    const base = '@/app/api/t/[tenantSlug]/admin/moderation/channels';
    ({ GET } = await import(`${base}/route`));
    ({ PATCH } = await import(`${base}/[channelId]/route`));
});
beforeEach(() => {
    keys.length = 0;
    ctx = { userId: 'u-mod', tenantId: 't1', tenantSlug: 'platform', permissions: { canAdmin: true } };
    list.mockReset().mockResolvedValue([]);
    set.mockReset().mockResolvedValue({ id: 'c1' });
});
afterAll(() => {
    if (before === undefined) delete process.env.PLATFORM_TENANT_SLUG;
    else process.env.PLATFORM_TENANT_SLUG = before;
});

it('asks for admin.manage, and names the person from the session', async () => {
    expect((await read()).status).toBe(200);
    const res = await change(JSON.stringify({ slowModeSeconds: 60, archived: true, actor: 'x', userId: 'y' }));
    expect(res.status).toBe(200);
    expect(keys).toEqual(['admin.manage', 'admin.manage']);
    expect(set).toHaveBeenCalledWith({
        channelId: 'c1', slowModeSeconds: 60, archived: true, actor: { kind: 'user', userId: 'u-mod' },
    });
});

it.each([
    ['another farm', { tenantSlug: 'some-farm' }, 404],
    ['an API key of the platform tenant', { apiKeyId: 'k1' }, 403],
])('refuses %s on both routes', async (_who, over, status) => {
    ctx = { ...ctx, ...over };
    expect((await read()).status).toBe(status);
    expect((await change('{"archived":true}')).status).toBe(status);
    expect(list).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
});

it.each(['{}', 'not json', '{"slowModeSeconds":45}', '{"slowModeSeconds":-1}', '{"archived":"yes"}'])(
    'refuses %s', async (body) => {
        const res = await change(body);
        expect(res.status).toBe(400);
        expect((await res.json()).error.code).toBe('INVALID_BODY');
        expect(set).not.toHaveBeenCalled();
    },
);
