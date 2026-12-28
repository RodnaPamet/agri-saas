/**
 * The moderation console's SESSION door admits a person, never a farm API key.
 *
 * A key on the platform farm with `*` or admin read+write resolves to an
 * `admin.manage` context, so without this refusal it could decide notices,
 * restore, suspend, lift and queue statements — each attributed to
 * `user:<the key's creator>`, who pressed nothing. Machine access is the keyed
 * `/api/admin/moderation/*` door.
 *
 * The population is DERIVED: every handler exported by every `route.ts` under
 * the session moderation directory, so a new route is covered the day it
 * exists. Each is driven with an API-key context and must answer 403
 * `API_KEY_FAMILY_NOT_ENABLED` without calling a single usecase.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { NextRequest } from 'next/server';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

let mockCtx: Record<string, unknown> = {};
jest.mock('@/lib/security/permission-middleware', () => ({
    requirePermission:
        (_key: string, handler: unknown) =>
        async (req: unknown, routeArgs: { params: Promise<unknown> }) => {
            const params = await routeArgs.params;
            return (handler as (r: unknown, a: unknown, c: unknown) => Promise<unknown>)(
                req, { ...routeArgs, params }, mockCtx,
            );
        },
}));
jest.mock('@/lib/auth/platform-support', () => ({
    assertPlatformSupport: () => undefined,
    isPlatformTenant: () => true,
}));

const usecaseCalls: string[] = [];
function spyModule(names: string[]) {
    return Object.fromEntries(
        names.map((n) => [n, jest.fn(async () => { usecaseCalls.push(n); return {}; })]),
    );
}
jest.mock('@/app-layer/usecases/moderation', () => spyModule([
    'listDecisionsWithoutStatement', 'listNotices', 'actOnNotice', 'listUndeliveredStatements',
    'queueStatement', 'moderationHandlingStats', 'restoreRemovedContent',
]));
jest.mock('@/app-layer/usecases/account-suspension', () =>
    spyModule(['suspendAccount', 'liftSuspension']));
jest.mock('@/app-layer/usecases/channel-bans', () =>
    spyModule(['banNoticeAuthor', 'liftChannelBan']));

const DIR = 'src/app/api/t/[tenantSlug]/admin/moderation';
const ROUTES = collectSourceFiles({ roots: [DIR], extensions: ['.ts'], floor: 6 })
    .filter((f) => path.basename(f) === 'route.ts');
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

function makeReq(method: string, url: string): NextRequest {
    const u = new URL(url);
    return {
        method, headers: new Headers(), nextUrl: u, url: u.toString(),
        json: async () => ({ reportId: 'cr-1', actionKind: 'NONE', rationale: 'r', actionId: 'a',
            userId: 'u', reason: 'r', recipientUserId: 'u', bodyRendered: 'b' }),
    } as unknown as NextRequest;
}

const cases: Array<[string, string]> = [];
for (const file of ROUTES) {
    const src = blankNonCode(fs.readFileSync(file, 'utf8'));
    for (const m of METHODS) {
        if (new RegExp(`export const ${m}\\b`).test(src)) {
            cases.push([path.relative(process.cwd(), file), m]);
        }
    }
}

describe('the moderation session door refuses a farm API key', () => {
    it('finds the population it is about', () => {
        console.log(`[moderation-console-api-key] ${ROUTES.length} route(s), ${cases.length} handler(s)`);
        expect(cases.length).toBeGreaterThanOrEqual(9);
    });

    it.each(cases)('%s %s → 403, no usecase called', async (file, method) => {
        usecaseCalls.length = 0;
        mockCtx = {
            userId: 'u-key-creator', tenantId: 't-platform', tenantSlug: 'platform',
            apiKeyId: 'key-1', apiKeyScopes: ['*'],
        };
        const mod = require(path.join(process.cwd(), file.replace(/\.ts$/, '')));
        const sub = path.dirname(file).split(path.sep).pop();
        const res: Response = await mod[method](
            makeReq(method, `http://localhost:3000/api/t/platform/admin/moderation/${sub}`),
            { params: Promise.resolve({ tenantSlug: 'platform' }) },
        );
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: { code: string } };
        expect(body.error.code).toBe('API_KEY_FAMILY_NOT_ENABLED');
        expect(usecaseCalls).toEqual([]);
    });

    it('a PERSON on the same door still reaches the usecase — control', async () => {
        usecaseCalls.length = 0;
        mockCtx = { userId: 'u-moderator', tenantId: 't-platform', tenantSlug: 'platform' };
        const { GET } = require(path.join(process.cwd(), DIR, 'notices/route'));
        const res: Response = await GET(
            makeReq('GET', 'http://localhost:3000/api/t/platform/admin/moderation/notices'),
            { params: Promise.resolve({ tenantSlug: 'platform' }) },
        );
        expect(res.status).toBe(200);
        expect(usecaseCalls).toEqual(['listNotices']);
    });
});
