/**
 * The two doors of a channel ban (#3785): the session one the console calls and
 * the platform-key one. What is pinned is who is RECORDED as having decided, and
 * that a user id in the body reaches nothing: a ban names a notice, and the
 * person is read off the post.
 *
 * That the session door refuses a farm API key is held for every route in its
 * directory by `moderation-console-api-key-refused`.
 */
import type { NextRequest } from 'next/server';

const permissionKeys: string[] = [];
jest.mock('@/lib/security/permission-middleware', () => ({
    requirePermission:
        (key: string, handler: unknown) =>
        async (req: unknown, routeArgs: { params: unknown }) => {
            permissionKeys.push(key);
            return (handler as (r: unknown, a: unknown, c: unknown) => Promise<unknown>)(
                req, { params: await routeArgs.params },
                { userId: 'u-moderator', tenantId: 't-platform', tenantSlug: 'platform' },
            );
        },
}));
const assertPlatformSupport = jest.fn();
jest.mock('@/lib/auth/platform-support', () => ({
    assertPlatformSupport: (...a: unknown[]) => assertPlatformSupport(...a),
    isPlatformTenant: () => true,
}));
const platformKeyGate = jest.fn();
jest.mock('@/lib/auth/platform-key-gate', () => ({
    platformKeyGate: (...a: unknown[]) => platformKeyGate(...a),
}));
const banNoticeAuthor = jest.fn();
const liftChannelBan = jest.fn();
jest.mock('@/app-layer/usecases/channel-bans', () => ({
    banNoticeAuthor: (...a: unknown[]) => banNoticeAuthor(...a),
    liftChannelBan: (...a: unknown[]) => liftChannelBan(...a),
}));

import { DELETE as keyedDelete, POST as keyedPost } from '@/app/api/admin/moderation/channel-bans/route';
import { DELETE, POST } from '@/app/api/t/[tenantSlug]/admin/moderation/channel-bans/route';
import { isPublicPath } from '@/lib/auth/guard';
import { codedForbidden } from '@/lib/errors/types';

function req(method: string, body: unknown): NextRequest {
    const url = new URL('http://localhost:3000/api/x/channel-bans');
    return {
        method, headers: new Headers(), nextUrl: url, url: url.toString(), json: async () => body,
    } as unknown as NextRequest;
}
const params = { params: Promise.resolve({ tenantSlug: 'platform' }) };
const SESSION = { kind: 'user', userId: 'u-moderator' };
const KEY = { kind: 'platform-key', generation: 'previous' };

beforeEach(() => {
    permissionKeys.length = 0;
    jest.resetAllMocks();
    platformKeyGate.mockReturnValue({ ok: true, actor: { generation: 'previous' } });
    banNoticeAuthor.mockResolvedValue({ actionId: 'ma-1', alreadyBanned: false });
    liftChannelBan.mockResolvedValue({ liftActionId: null, lifted: false });
});

describe('channel-bans routes', () => {
    it.each([
        ['session', (b: unknown) => POST(req('POST', b), params), SESSION],
        ['platform key', (b: unknown) => keyedPost(req('POST', b), params), KEY],
    ])('%s: a ban passes the notice, the reason and its own actor, and nothing else', async (_n, call, actor) => {
        const res = await call({ reportId: 'cr-1', rationale: 'spam', userId: 'u-victim', actor: { kind: 'user', userId: 'x' } });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ actionId: 'ma-1', alreadyBanned: false });
        expect(banNoticeAuthor).toHaveBeenCalledWith({ reportId: 'cr-1', rationale: 'spam', actor });
    });

    it.each([
        ['session', (b: unknown) => DELETE(req('DELETE', b), params), SESSION],
        ['platform key', (b: unknown) => keyedDelete(req('DELETE', b), params), KEY],
    ])('%s: a lift passes the action id; nothing to lift is a 200', async (_n, call, actor) => {
        const res = await call({ actionId: 'ma-1', rationale: 'appeal', channelId: 'c', userId: 'u' });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ liftActionId: null, lifted: false });
        expect(liftChannelBan).toHaveBeenCalledWith({ actionId: 'ma-1', rationale: 'appeal', actor });
    });

    it('every method refuses a missing or blank reason', async () => {
        for (const rationale of [undefined, '', '   ']) {
            for (const res of [
                await POST(req('POST', { reportId: 'cr-1', rationale }), params),
                await DELETE(req('DELETE', { actionId: 'ma-1', rationale }), params),
                await keyedPost(req('POST', { reportId: 'cr-1', rationale }), params),
                await keyedDelete(req('DELETE', { actionId: 'ma-1', rationale }), params),
            ]) expect(res.status).toBe(400);
        }
        expect(banNoticeAuthor).not.toHaveBeenCalled();
        expect(liftChannelBan).not.toHaveBeenCalled();
    });

    it('the session door runs both gates, and a refusal from the second writes nothing', async () => {
        await POST(req('POST', { reportId: 'cr-1', rationale: 'r' }), params);
        await DELETE(req('DELETE', { actionId: 'ma-1', rationale: 'r' }), params);
        expect(permissionKeys).toEqual(['admin.manage', 'admin.manage']);
        expect(assertPlatformSupport).toHaveBeenCalledTimes(2);

        banNoticeAuthor.mockClear();
        assertPlatformSupport.mockImplementation(() => { throw codedForbidden('PLATFORM_ONLY', 'no'); });
        expect((await POST(req('POST', { reportId: 'cr-1', rationale: 'r' }), params)).status).toBe(403);
        expect(banNoticeAuthor).not.toHaveBeenCalled();
    });

    it('the keyed door is reachable past the Edge, and refuses without the key', async () => {
        expect(isPublicPath('/api/admin/moderation/channel-bans')).toBe(true);
        platformKeyGate.mockReturnValue({ ok: false, response: new Response(null, { status: 401 }) });
        expect((await keyedPost(req('POST', { reportId: 'cr-1', rationale: 'r' }), params)).status).toBe(401);
        expect((await keyedDelete(req('DELETE', { actionId: 'ma-1', rationale: 'r' }), params)).status).toBe(401);
        expect(banNoticeAuthor).not.toHaveBeenCalled();
        expect(liftChannelBan).not.toHaveBeenCalled();
    });
});
