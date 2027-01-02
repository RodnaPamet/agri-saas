/**
 * Every farm-data export is refused to a role whose `reports.export` is off,
 * built-in or custom (owner decision 2026-12-23).
 *
 * The routes come from the FILESYSTEM: every handler under `src/app/api` that
 * names a download or sends a document to Drive has to be in one of the two
 * lists below. The exports are then RUN, as each refused role and as one that
 * may export, so an entry here cannot pass on its name alone.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { PrismaClient, Role } from '@prisma/client';
import { NextRequest } from 'next/server';

const getTenantCtxMock = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual('@/app-layer/context'),
    getTenantCtx: (...a: unknown[]) => getTenantCtxMock(...a),
}));

import { ROOT, routeFiles } from '../../scripts/lib/api-routes';
import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { blankNonCode } from '../helpers/blank-non-code';
import { createTenant, createUser } from '../helpers/factories';
import { makeRequestContext } from '../helpers/make-context';
import type { RequestContext } from '@/app-layer/types';
import { buildDiaryOffer } from '@/app-layer/ai/assistant/documents';
import { assertCanExport } from '@/app-layer/policies/common';
import { buildTenantObjectKey, getStorageProvider } from '@/lib/storage';
import { ALL_ROLES, getPermissionsForRole } from '@/lib/permissions';

jest.setTimeout(180_000);

const T = 'src/app/api/t/[tenantSlug]';
type Call = { method: 'GET' | 'POST'; query?: string; body?: unknown };

const SQUARE = { type: 'Polygon', coordinates: [[[25, 43], [25.001, 43], [25.001, 43.001], [25, 43.001], [25, 43]]] };
const PERIOD = { from: '2026-01-01', to: '2026-12-31' };
const BLOCKS = { blocks: [{ id: '99871-1', geometry: SQUARE }] };

/** A file made from the farm's data, and a request that reaches the check. */
const EXPORTS: Record<string, Call> = {
    [`${T}/agro/exports/seu/route.ts`]: { method: 'GET' },
    [`${T}/agro/exports/seu/blocks/route.ts`]: { method: 'POST', body: BLOCKS },
    [`${T}/agro/exports/terminal/route.ts`]: { method: 'GET' },
    [`${T}/agro/locations/[locationId]/exports/seu/route.ts`]: { method: 'GET' },
    [`${T}/agro/locations/[locationId]/exports/terminal/route.ts`]: { method: 'GET' },
    [`${T}/arenda/art70/pdf/route.ts`]: { method: 'POST', body: { farmingYear: 2027, ekatte: '99871', choices: [{ propertyId: 'none', choice: 'WISH' }] } },
    [`${T}/arenda/registration/pdf/route.ts`]: { method: 'GET' },
    [`${T}/arenda/rent/route.ts`]: { method: 'GET', query: 'year=2026&format=csv' },
    [`${T}/arenda/rent/statement/route.ts`]: { method: 'GET', query: 'year=2026' },
    [`${T}/arenda/rent/payouts/[payoutId]/receipt/route.ts`]: { method: 'GET' },
    [`${T}/inventory/lots/[lotId]/trace/export/route.ts`]: { method: 'GET', query: 'format=csv' },
    [`${T}/journal/activities/[treatmentGroupId]/campaign-diary/route.ts`]: { method: 'GET' },
    [`${T}/journal/treatments/[treatmentGroupId]/farm-record/route.ts`]: { method: 'GET' },
    [`${T}/journal/treatments/[treatmentGroupId]/farm-record/drive/route.ts`]: { method: 'POST' },
    [`${T}/journal/treatments/[treatmentGroupId]/spray-record/route.ts`]: { method: 'GET' },
    [`${T}/locations/[id]/farm-record/route.ts`]: { method: 'POST', body: PERIOD },
    [`${T}/locations/[id]/farm-record/drive/route.ts`]: { method: 'POST', body: PERIOD },
    [`${T}/reports/campaign-diary/route.ts`]: { method: 'POST', query: 'campaign=2025-2026' },
    [`${T}/reports/rent-roll/route.ts`]: { method: 'GET', query: 'format=csv' },
    [`${T}/reports/season-diary/route.ts`]: { method: 'POST', query: 'seasonId=none' },
    [`${T}/reports/spray-records/route.ts`]: { method: 'GET', query: 'year=2026&format=csv' },
    [`${T}/reports/year-on-farm/route.ts`]: { method: 'POST', body: {} },
};

/** Behind the same check without sending a file, so not found by the scan. */
const ALSO_REFUSED: Record<string, Call> = {
    [`${T}/agro/exports/seu/preview/route.ts`]: { method: 'GET' },
    [`${T}/agro/exports/seu/blocks/preview/route.ts`]: { method: 'POST', body: BLOCKS },
    [`${T}/agro/locations/[locationId]/exports/seu/preview/route.ts`]: { method: 'GET' },
};

const NOT_FARM_EXPORTS: Record<string, string> = {
    'src/app/api/account/export/route.ts': 'a person\'s copy of their own data (GDPR), whatever their role in a farm',
    'src/app/api/org/[orgSlug]/portfolio/export/route.ts': 'an organisation\'s summary, under the organisation\'s own `canExportReports`; no farm role in it',
    'src/app/api/public/media/[hash]/route.ts': 'a published image, shown inline',
    [`${T}/admin/promotions/[id]/source/route.ts`]: 'the platform console, an uploaded promotion file shown inline',
    [`${T}/documents/[documentId]/content/route.ts`]: 'a file somebody uploaded, under `documents.view`',
    [`${T}/evidence/files/[fileId]/download/route.ts`]: 'a file somebody uploaded, under `evidence.download`; a saved ДНЕВНИК is refused, tested below',
    [`${T}/farm-brand/media/[hash]/route.ts`]: 'the farm\'s own logo, shown inline',
    [`${T}/farm-brand/share-card/route.ts`]: 'a card for the public page, holding only what that page shows',
};

const SENDS_A_FILE = /content-disposition['"`]\s*:|contentDisposition\(|csvResponse\(|ToDrive\(|['"`](?:text\/csv|application\/(?:pdf|zip))[^'"`]*['"`]/i;
/** Reads an upload: the types above are what it ACCEPTS. */
const READS_UPLOAD = /\.formData\(\)/;

describe('which routes send a file', () => {
    const found = routeFiles().filter((f) => {
        const src = blankNonCode(fs.readFileSync(path.join(ROOT, f), 'utf8'), { strings: false });
        return SENDS_A_FILE.test(src) && !(READS_UPLOAD.test(src) && !/contentDisposition\(/.test(src));
    });

    it('is exactly the two lists', () => {
        console.log(`[exports-need-the-export-switch] ${found.length} routes send a file, ${Object.keys(EXPORTS).length} export farm data`);
        expect([...found].sort()).toEqual([...Object.keys(EXPORTS), ...Object.keys(NOT_FARM_EXPORTS)].sort());
    });
});

describe('assertCanExport', () => {
    const allowed = (c: RequestContext) => {
        try { assertCanExport(c); return true; } catch { return false; }
    };

    it('follows the switch for the built-in roles', () => {
        expect(ALL_ROLES.filter((r) => allowed(makeRequestContext(r))).sort()).toEqual(['ADMIN', 'AUDITOR', 'EDITOR', 'OWNER']);
    });

    it('lets a custom role on a READER base export once the switch is on', () => {
        const grid = structuredClone(getPermissionsForRole('READER'));
        grid.reports.export = true;
        expect(allowed(makeRequestContext('READER', { appPermissions: grid }))).toBe(true);
    });

    it('leaves an API key to its scopes, and refuses a context with no grid', () => {
        expect(allowed(makeRequestContext('READER', { apiKeyId: 'k1' }))).toBe(true);
        expect(allowed(makeRequestContext('ADMIN', { appPermissions: undefined as never }))).toBe(false);
    });
});

const describeFn = DB_AVAILABLE ? describe : describe.skip;
describeFn('the exports, run', () => {
    const prisma = prismaTestClient() as PrismaClient;
    const tenantId = randomUUID();
    const tenantSlug = `ex-${tenantId.slice(0, 8)}`;
    const userId = randomUUID();

    const ctx = (role: Role, withExport?: false): RequestContext => {
        const grid = structuredClone(getPermissionsForRole(role));
        if (withExport === false) grid.reports.export = false;
        return makeRequestContext(role, { tenantId, tenantSlug, userId, appPermissions: grid });
    };
    const REFUSED: Array<[string, RequestContext]> = [
        ['READER', ctx('READER')],
        ['MECHANISATOR', ctx('MECHANISATOR')],
        ['a custom ADMIN with export off', ctx('ADMIN', false)],
    ];

    beforeAll(async () => {
        await createTenant(prisma, { id: tenantId, slug: tenantSlug });
        await createUser(prisma, { id: userId, email: `${userId}@test.local` });
        await prisma.tenantMembership.create({ data: { tenantId, userId, role: 'ADMIN', status: 'ACTIVE' } });
    });
    const stored: string[] = [];
    afterAll(async () => {
        for (const key of stored) await getStorageProvider().delete(key);
        await prisma.$disconnect();
    });

    async function run(file: string, call: Call, as: RequestContext, ids: Record<string, string> = {}) {
        getTenantCtxMock.mockResolvedValue(as);
        const mod = (await import(path.join(ROOT, file))) as Record<string, (r: NextRequest, c: unknown) => Promise<Response>>;
        const params = Object.fromEntries([...file.matchAll(/\[(\w+)\]/g)].map((m) => [m[1], ids[m[1]] ?? randomUUID()]));
        const req = new NextRequest(`http://localhost/api/t/${tenantSlug}/x${call.query ? `?${call.query}` : ''}`, {
            method: call.method,
            ...(call.body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(call.body) }),
        });
        const res = await mod[call.method](req, { params: Promise.resolve({ ...params, tenantSlug }) });
        const text = await res.text();
        const code = /"code":"([A-Z_]+)"/.exec(text)?.[1] ?? null;
        return { status: res.status, code };
    }

    const cases = Object.entries({ ...EXPORTS, ...ALSO_REFUSED });

    it.each(cases)('%s', async (file, call) => {
        for (const [who, as] of REFUSED) {
            const got = await run(file, call, as);
            // Drive is for administrators, which a built-in READER is not told twice.
            const code = file.includes('/drive/') && !as.permissions.canAdmin ? 'ADMIN_FORBIDDEN_FOR_ROLE' : 'ROLE_PERMISSION_WITHHELD';
            expect({ who, ...got }).toEqual({ who, status: 403, code });
        }
        // The control: with the switch on the same request gets past it. The
        // farm is empty, so what follows may be a 404, never this refusal.
        const ok = await run(file, call, ctx('ADMIN'));
        expect(ok.code).not.toBe('ROLE_PERMISSION_WITHHELD');
        expect(ok.status).toBeLessThan(500);
    });

    it('the same figures on screen stay open to a READER', async () => {
        expect(await run(`${T}/reports/rent-roll/route.ts`, { method: 'GET' }, ctx('READER'))).toMatchObject({ status: 200 });
        expect(await run(`${T}/arenda/rent/route.ts`, { method: 'GET', query: 'year=2026' }, ctx('READER'))).toMatchObject({ status: 200 });
        expect(await run(`${T}/reports/rent-roll/route.ts`, { method: 'GET', query: 'format=pdf' }, ctx('READER'))).toMatchObject({ status: 403 });
    });

    it('a saved ДНЕВНИК needs the switch; a file somebody uploaded does not', async () => {
        const file = async (domain: 'reports' | 'evidence') => {
            const pathKey = buildTenantObjectKey(tenantId, domain, 'f.pdf');
            await getStorageProvider().write(pathKey, Buffer.from('%PDF'), { mimeType: 'application/pdf' });
            stored.push(pathKey);
            return prisma.fileRecord.create({ data: {
                tenantId, domain, pathKey, originalName: 'f.pdf',
                mimeType: 'application/pdf', sizeBytes: 4, sha256: 'a'.repeat(64), status: 'STORED',
                uploadedByUserId: userId, storedAt: new Date(), scanStatus: 'CLEAN',
            } });
        };
        const get = async (domain: 'reports' | 'evidence', as: RequestContext) =>
            (await run(`${T}/evidence/files/[fileId]/download/route.ts`, { method: 'GET' }, as, { fileId: (await file(domain)).id })).code;
        expect(await get('reports', ctx('ADMIN', false))).toBe('ROLE_PERMISSION_WITHHELD');
        expect(await get('reports', ctx('ADMIN'))).not.toBe('ROLE_PERMISSION_WITHHELD');
        expect(await get('evidence', ctx('ADMIN', false))).not.toBe('ROLE_PERMISSION_WITHHELD');
    });

    it('the assistant offers no download to a role that could not open it', async () => {
        const args = { document: 'farm-campaign', campaign: '2025-2026' } as const;
        await expect(buildDiaryOffer(ctx('READER'), args)).rejects.toMatchObject({ code: 'ROLE_PERMISSION_WITHHELD' });
        await expect(buildDiaryOffer(ctx('EDITOR'), args)).resolves.toMatchObject({ kind: 'farm-campaign' });
    });
});
