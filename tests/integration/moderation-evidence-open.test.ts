/**
 * #3758, part 1 — a moderator opens the saved copy of a reported item.
 *
 * Against a real database, because every property worth having here is a
 * property of the data path: the copy is decrypted by the Prisma extension
 * (raw SQL would return an envelope), the chain entry is a real hash-chained
 * row, and "the text is withheld when the entry cannot be written" only means
 * something if the text was really there to withhold.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

let mockFailAppend = false;
jest.mock('@/lib/audit/platform-audit-writer', () => {
    const actual = jest.requireActual('@/lib/audit/platform-audit-writer');
    return {
        ...actual,
        appendPlatformAuditEntry: jest.fn((...args: unknown[]) =>
            mockFailAppend
                ? Promise.reject(new Error('chain writer down'))
                : actual.appendPlatformAuditEntry(...args),
        ),
    };
});

import prisma from '@/lib/prisma';
import { actOnNotice, listNotices } from '@/app-layer/usecases/moderation';
import { openNoticeEvidence, NO_SNAPSHOT, COPY_UNREADABLE } from '@/app-layer/usecases/moderation-evidence';
import { encryptField } from '@/lib/security/encryption';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const reports: string[] = [];
const listings: string[] = [];
const users: string[] = [];
const tenants: string[] = [];
const KEY = { kind: 'platform-key', generation: 'current' } as const;

async function makeListing(): Promise<string> {
    const id = `el-3758-${randomUUID()}`;
    await raw.$executeRawUnsafe(
        `INSERT INTO "ExchangeListing"
           ("id","sellerTenantId","sellerUserId","side","kind","commodity",
            "quantityTonnes","regionCode","regionName","lat","lon","updatedAt")
         VALUES ($1,$2,$3,'SELL'::"ExchangeSide",'CULTURE'::"ExchangeKind",
                 'wheat',10,'BG-16','Пловдив',42.1,24.7,NOW())`,
        id, `t-3758-${randomUUID()}`, `u-3758-${randomUUID()}`,
    );
    listings.push(id);
    return id;
}

/** A notice from a SIGNED-IN reporter, so there is an id the reader must not leak. */
async function fileNotice(subjectId: string, reporterUserId: string): Promise<string> {
    const id = `cr-3758-${randomUUID()}`;
    await raw.$executeRawUnsafe(
        `INSERT INTO "ContentReport"
           ("id","subjectKind","subjectId","reasonCode","status","detail","reporterUserId")
         VALUES ($1,'LISTING',$2,'SCAM_OR_FRAUD'::"ReportReasonCode",'RECEIVED',$3,$4)`,
        id, subjectId, encryptField('this is a scam'), reporterUserId,
    );
    reports.push(id);
    return id;
}

/** Written through the EXTENDED client, so `body` is encrypted at rest as in production. */
async function snapshot(reportId: string, subjectId: string, body: string, captureError: string | null = null) {
    await prisma.reportSnapshot.create({
        data: { reportId, subjectKind: 'LISTING', subjectId, body, captureError },
    });
}

async function openings(reportId: string) {
    return raw.$queryRawUnsafe<Array<{ d: string; actorUserId: string | null }>>(
        `SELECT "detailsJson"::text AS d, "actorUserId" FROM "PlatformAuditLog"
         WHERE "scope" = 'moderation' AND "action" = 'MODERATION_EVIDENCE_OPENED'
           AND "detailsJson"->>'reportId' = $1`,
        reportId,
    );
}

describeFn('#3758 — opening a notice’s saved copy', () => {
    beforeAll(async () => { await raw.$connect(); });
    afterEach(() => { mockFailAppend = false; });
    afterAll(async () => {
        if (reports.length) {
            await raw.$executeRawUnsafe(`DELETE FROM "StatementOfReasons" WHERE "actionId" IN (SELECT "id" FROM "ModerationAction" WHERE "reportId" = ANY($1::text[]))`, reports);
            await raw.$executeRawUnsafe(`DELETE FROM "ModerationAction" WHERE "reportId" = ANY($1::text[])`, reports);
            await raw.$executeRawUnsafe(`DELETE FROM "ReportSnapshot" WHERE "reportId" = ANY($1::text[])`, reports);
            await raw.$executeRawUnsafe(`DELETE FROM "ContentReport" WHERE "id" = ANY($1::text[])`, reports);
        }
        if (listings.length) {
            await raw.$executeRawUnsafe(`DELETE FROM "ExchangeListing" WHERE "id" = ANY($1::text[])`, listings);
        }
        if (tenants.length) {
            // The last-OWNER trigger refuses a plain delete of the only owner.
            await raw.$transaction([
                raw.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`),
                raw.$executeRawUnsafe(`DELETE FROM "TenantMembership" WHERE "tenantId" = ANY($1::text[])`, tenants),
                raw.$executeRawUnsafe(`DELETE FROM "FarmBrand" WHERE "tenantId" = ANY($1::text[])`, tenants),
                raw.$executeRawUnsafe(`DELETE FROM "Tenant" WHERE "id" = ANY($1::text[])`, tenants),
            ]);
        }
        if (users.length) {
            await raw.$executeRawUnsafe(`DELETE FROM "User" WHERE "id" = ANY($1::text[])`, users);
        }
        await raw.$disconnect();
    });

    it('returns the decrypted copy, and records the opening without the text', async () => {
        const listing = await makeListing();
        const reporter = `u-reporter-${randomUUID()}`;
        const noticeId = await fileNotice(listing, reporter);
        const text = `Пшеница 10 т, плащане предварително ${randomUUID()}`;
        await snapshot(noticeId, listing, text);

        // Control: the copy really is ciphertext at rest, so a plaintext answer
        // below is the extension decrypting it, not a plaintext column.
        const [atRest] = await raw.$queryRawUnsafe<Array<{ body: string }>>(
            `SELECT "body" FROM "ReportSnapshot" WHERE "reportId" = $1`, noticeId);
        expect(atRest.body).toMatch(/^v[12]:/);

        const ev = await openNoticeEvidence({ noticeId, actor: KEY });
        expect(ev).toMatchObject({
            state: 'captured', noticeId, subjectKind: 'LISTING', subjectId: listing,
            captureError: null, body: text,
        });

        // Never the reporter: not as a field, not anywhere in the payload.
        expect(Object.keys(ev).sort()).toEqual(
            ['accountIds', 'body', 'captureError', 'capturedAt', 'media', 'noticeId', 'state', 'subjectId', 'subjectKind']);
        expect(JSON.stringify(ev)).not.toContain(reporter);

        const rows = await openings(noticeId);
        expect(rows).toHaveLength(1);
        const details = JSON.parse(rows[0].d);
        expect(details).toEqual({
            reportId: noticeId, subjectKind: 'LISTING',
            moderatorRef: 'platform-key:current', captured: true,
        });
        // The chain carries no text and no subject id.
        expect(rows[0].d).not.toContain(text.slice(0, 20));
        expect(rows[0].d).not.toContain(listing);
        expect(rows[0].actorUserId).toBeNull();
    });

    it('attributes a session opening to the person', async () => {
        const listing = await makeListing();
        const noticeId = await fileNotice(listing, `u-r-${randomUUID()}`);
        await snapshot(noticeId, listing, 'копие');
        const userId = `u-mod-${randomUUID()}`;

        await openNoticeEvidence({ noticeId, actor: { kind: 'user', userId } });

        const [row] = await openings(noticeId);
        expect(JSON.parse(row.d).moderatorRef).toBe(`user:${userId}`);
        expect(row.actorUserId).toBe(userId);
    });

    it('WITHHOLDS the text when the opening cannot be recorded', async () => {
        const listing = await makeListing();
        const noticeId = await fileNotice(listing, `u-r-${randomUUID()}`);
        const text = `secret ${randomUUID()}`;
        await snapshot(noticeId, listing, text);

        mockFailAppend = true;
        const err = await openNoticeEvidence({ noticeId, actor: KEY }).then(
            (v) => { throw new Error(`returned ${JSON.stringify(v)}`); },
            (e: unknown) => e as { code: string; status: number; message: string },
        );
        expect(err.code).toBe('MODERATION_EVIDENCE_UNRECORDED');
        expect(err.status).toBe(503);
        expect(err.message).not.toContain(text);
        expect(await openings(noticeId)).toHaveLength(0);

        // Positive control: the same call reads once the writer is back, so
        // the refusal above was the gate and not a broken fixture.
        mockFailAppend = false;
        await expect(openNoticeEvidence({ noticeId, actor: KEY })).resolves.toMatchObject({ body: text });
    });

    // ── #3850 — the accounts behind the item ─────────────────────────────
    async function person(over: { pseudonymised?: boolean } = {}) {
        const id = `u-3850-${randomUUID()}`;
        await raw.$executeRawUnsafe(
            `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt","pseudonymisedAt")
             VALUES ($1,$2,$2,NOW(),$3::timestamp)`,
            id, `enc-${id}`, over.pseudonymised ? new Date().toISOString() : null,
        );
        users.push(id);
        return id;
    }
    async function listingBy(seller: string) {
        const id = await makeListing();
        await raw.$executeRawUnsafe(`UPDATE "ExchangeListing" SET "sellerUserId" = $2 WHERE "id" = $1`, id, seller);
        return id;
    }

    it('names the seller behind a listing, and never the reporter', async () => {
        const seller = await person();
        const reporter = await person();
        const listing = await listingBy(seller);
        const noticeId = await fileNotice(listing, reporter);
        await snapshot(noticeId, listing, 'копие');
        const ev = await openNoticeEvidence({ noticeId, actor: KEY });
        expect(ev.accountIds).toEqual([seller]);
    });

    it('names nobody when the notifier could not see the item, or the account is erased', async () => {
        const listing = await listingBy(await person());
        const hidden = await fileNotice(listing, `u-r-${randomUUID()}`);
        await snapshot(hidden, listing, '', 'SUBJECT_NOT_VISIBLE');
        expect((await openNoticeEvidence({ noticeId: hidden, actor: KEY })).accountIds).toEqual([]);

        const gone = await listingBy(await person({ pseudonymised: true }));
        const erased = await fileNotice(gone, `u-r-${randomUUID()}`);
        await snapshot(erased, gone, 'копие');
        expect((await openNoticeEvidence({ noticeId: erased, actor: KEY })).accountIds).toEqual([]);
    });

    it('a farm page names the owners of the farm PINNED at capture, not whoever has the address now', async () => {
        const owner = await person();
        const tenantId = `t-3850-${randomUUID()}`;
        await raw.$executeRawUnsafe(
            `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,$1,$1,NOW())`, tenantId);
        tenants.push(tenantId);
        await raw.$executeRawUnsafe(
            `INSERT INTO "TenantMembership"("id","tenantId","userId","role","status","updatedAt")
             VALUES ($1,$2,$3,'OWNER','ACTIVE',NOW())`, `tm-${randomUUID()}`, tenantId, owner);
        const brand = await raw.farmBrand.create({ data: { tenantId }, select: { id: true } });

        const handle = `h-${randomUUID().slice(0, 8)}`;
        const noticeId = await fileNotice(handle, `u-r-${randomUUID()}`);
        await raw.$executeRawUnsafe(`UPDATE "ContentReport" SET "subjectKind" = 'PROFILE' WHERE "id" = $1`, noticeId);
        await prisma.reportSnapshot.create({ data: {
            reportId: noticeId, subjectKind: 'PROFILE', subjectId: handle, body: 'page',
            resolvedSubjectId: brand.id,
        } });
        expect((await openNoticeEvidence({ noticeId, actor: KEY })).accountIds).toEqual([owner]);

        // No pin: refuse rather than resolve the address today.
        await raw.$executeRawUnsafe(`UPDATE "ReportSnapshot" SET "resolvedSubjectId" = NULL WHERE "reportId" = $1`, noticeId);
        expect((await openNoticeEvidence({ noticeId, actor: KEY })).accountIds).toEqual([]);
    });

    it('still reads after the live item was deleted — it is a copy', async () => {
        const listing = await makeListing();
        const noticeId = await fileNotice(listing, `u-r-${randomUUID()}`);
        await snapshot(noticeId, listing, 'what the notifier saw');
        await raw.$executeRawUnsafe(`DELETE FROM "ExchangeListing" WHERE "id" = $1`, listing);

        await expect(openNoticeEvidence({ noticeId, actor: KEY })).resolves.toMatchObject({
            state: 'captured', body: 'what the notifier saw',
        });
    });

    it('answers "nothing captured" with the capture path’s reason, and records it', async () => {
        const noticeId = await fileNotice(`el-gone-${randomUUID()}`, `u-r-${randomUUID()}`);
        await snapshot(noticeId, 'x', '', 'SUBJECT_NOT_FOUND');

        await expect(openNoticeEvidence({ noticeId, actor: KEY })).resolves.toMatchObject({
            state: 'not_captured', captureError: 'SUBJECT_NOT_FOUND', body: null,
        });
        const [row] = await openings(noticeId);
        expect(JSON.parse(row.d).captured).toBe(false);
    });

    it('a copy this server cannot decrypt is NOT shown as the reported words', async () => {
        const noticeId = await fileNotice(`el-${randomUUID()}`, `u-r-${randomUUID()}`);
        // An envelope the extension cannot open, written raw — the shape a
        // lost or rotated-away key leaves behind.
        const envelope = 'v1:' + Buffer.from(randomUUID()).toString('base64');
        await raw.$executeRawUnsafe(
            `INSERT INTO "ReportSnapshot"("id","reportId","subjectKind","subjectId","body")
             VALUES ($1,$2,'LISTING','x',$3)`,
            `rs-${randomUUID()}`, noticeId, envelope,
        );
        const ev = await openNoticeEvidence({ noticeId, actor: KEY });
        expect(ev).toMatchObject({ state: 'not_captured', captureError: COPY_UNREADABLE, body: null });
        expect(JSON.stringify(ev)).not.toContain(envelope);
        const [row] = await openings(noticeId);
        expect(JSON.parse(row.d).captured).toBe(false);
    });

    it('answers NO_SNAPSHOT when no capture row exists', async () => {
        const noticeId = await fileNotice(`el-${randomUUID()}`, `u-r-${randomUUID()}`);
        await expect(openNoticeEvidence({ noticeId, actor: KEY })).resolves.toMatchObject({
            state: 'not_captured', captureError: NO_SNAPSHOT, capturedAt: null, body: null,
        });
    });

    it('refuses an unknown notice, and records nothing', async () => {
        const noticeId = `cr-none-${randomUUID()}`;
        await expect(openNoticeEvidence({ noticeId, actor: KEY })).rejects.toMatchObject({
            code: 'MODERATION_NOTICE_NOT_FOUND', status: 404,
        });
        expect(await openings(noticeId)).toHaveLength(0);
    });

    it('the queue shows a decided notice’s action id — what restore and statements ask for', async () => {
        const noticeId = await fileNotice(`el-${randomUUID()}`, `u-r-${randomUUID()}`);
        const before = (await listNotices({ status: 'RECEIVED', limit: 200 })).find((n) => n.id === noticeId);
        expect(before?.latestAction).toBeNull();

        const { actionId } = await actOnNotice({
            reportId: noticeId, actionKind: 'NONE', rationale: 'nothing to act on', actor: KEY,
        });
        const after = (await listNotices({ status: 'REJECTED', limit: 200 })).find((n) => n.id === noticeId);
        expect(after?.latestAction).toEqual({ id: actionId, actionKind: 'NONE' });
    });
});
