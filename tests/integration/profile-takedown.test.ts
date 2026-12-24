/**
 * A moderator can take a public farm page down — owner ruling 2026-12-21,
 * pre-launch.
 *
 * Before this a PROFILE notice was recorded and nothing could be done with it:
 * `captureSnapshot` answered `SUBJECT_KIND_NOT_CAPTURABLE`, `CONTENT_REMOVED`
 * on a PROFILE was refused as not performable, and `/f/{handle}` had no report
 * link. Every assertion here EXECUTES the real path against a real database:
 * the owner publishes through `projectFarmBrand`, a visitor files through
 * `fileNotice`, a moderator acts through `actOnNotice` and restores through
 * `restoreRemovedContent`, and the public page is read through
 * `readPublicFarmProfile` — the same function `/f/{handle}` renders from.
 *
 * ## The properties, each with its control
 *
 *   capture        the PUBLISHED projection only — a field the owner hid, and
 *                  a page never published, contribute nothing
 *   takedown       the page stops answering at commit, every ACTIVE OWNER gets
 *                  a statement, and a mere member does not
 *   it HOLDS       the owner publishing again is refused, and a content edit
 *                  (which reprojects a published farm) does not bring it back
 *   outsiders      a farm admin who is not the platform cannot reach the
 *                  moderation console, and another farm is untouched
 *   restore        the page comes back — only because the owner had left it
 *                  published; an owner who withdrew meanwhile stays withdrawn
 *   automatic      a sole owner suspended, or the farm soft-deleted, takes the
 *                  page down; a co-owner in good standing keeps it up
 */
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        env: new Proxy(actual.env, {
            get: (target, prop) =>
                prop === 'PLATFORM_TENANT_SLUG' ? 'platform-hq' : Reflect.get(target, prop),
        }),
    };
});

import { randomUUID } from 'crypto';

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';

import {
    claimFarmBrandHandle,
    projectFarmBrand,
    readFarmBrandDraft,
    readPublicFarmProfile,
    setFarmBrandPublication,
    updateFarmBrand,
} from '@/app-layer/usecases/public-farm-profile';
import { fileNotice } from '@/app-layer/usecases/trust-safety';
import { actOnNotice, listNotices, restoreRemovedContent } from '@/app-layer/usecases/moderation';
import { suspendAccount } from '@/app-layer/usecases/account-suspension';
import { resolvePublishedFarmNames } from '@/app-layer/usecases/person-attribution';
import { deleteTenantUnderOrg } from '@/app-layer/usecases/org-tenants';
import { assertPlatformSupport } from '@/lib/auth/platform-support';
import { encryptField, hashForLookup } from '@/lib/security/encryption';
import extended from '@/lib/prisma';

import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const REQUIRE_DB = process.env.INTEGRATION_REQUIRE_DB === '1';
if (REQUIRE_DB && !DB_AVAILABLE) {
    throw new Error('INTEGRATION_REQUIRE_DB=1 but no database is reachable.');
}
const describeFn = DB_AVAILABLE ? describe : describe.skip;

/** RAW: a column read is the DATABASE's answer, not the extension's. */
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });

const SFX = randomUUID().slice(0, 8);
const ACTOR = { kind: 'platform-key', generation: 'current' } as const;
const handles: string[] = [];

async function makeUser(tag: string): Promise<string> {
    const id = `u-ptd-${SFX}-${tag}-${randomUUID().slice(0, 6)}`;
    const email = `${id}@example.test`;
    await db.$executeRawUnsafe(
        `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt") VALUES ($1,$2,$3,NOW())`,
        id, encryptField(email), hashForLookup(email),
    );
    return id;
}

async function addMember(tenantId: string, userId: string, role: string): Promise<void> {
    await db.$executeRawUnsafe(
        `INSERT INTO "TenantMembership"("id","tenantId","userId","role","status","updatedAt")
         VALUES ($1,$2,$3,$4::"Role",'ACTIVE'::"MembershipStatus",NOW())`,
        `tm-ptd-${SFX}-${randomUUID().slice(0, 8)}`, tenantId, userId, role,
    );
}

/**
 * A farm with two ACTIVE OWNERs and an EDITOR, published through the OWNER's
 * own path. The about text is HIDDEN, so the projection omits it — which is
 * what the capture must respect.
 */
async function aPublishedFarm(opts: { owners?: number; organizationId?: string } = {}) {
    const tenantId = `t-ptd-${SFX}-${randomUUID().slice(0, 8)}`;
    const handle = `ptd-${SFX}-${randomUUID().slice(0, 6)}`;
    handles.push(handle);
    await db.tenant.create({
        data: {
            id: tenantId,
            name: 'Ферма',
            slug: tenantId,
            ...(opts.organizationId ? { organizationId: opts.organizationId } : {}),
        },
    });
    const owners: string[] = [];
    for (let i = 0; i < (opts.owners ?? 2); i += 1) {
        const id = await makeUser(`owner${i}`);
        await addMember(tenantId, id, 'OWNER');
        owners.push(id);
    }
    const editor = await makeUser('editor');
    await addMember(tenantId, editor, 'EDITOR');
    await db.farmBrand.create({
        data: {
            tenantId,
            handle,
            displayName: 'Стопанство Победа',
            tagline: 'Зърно от Добруджа',
            about: 'SECRET-HIDDEN-ABOUT',
            hideAbout: true,
            oblast: 'Добрич',
            crops: ['пшеница'],
            published: true,
            consentedAt: new Date(),
            consentTextVersion: 'v2',
        },
    });
    const ownerCtx = makeRequestContext('OWNER', {
        tenantId,
        tenantSlug: tenantId,
        userId: owners[0],
    });
    await projectFarmBrand(ownerCtx);
    return { tenantId, handle, owners, editor, ownerCtx };
}

/**
 * Through the EXTENDED client: `ReportSnapshot.body` is encrypted at rest, so a
 * raw read returns the envelope. The raw half asserts exactly that, so the
 * evidence is shown to be both readable to a moderator and not plaintext.
 */
async function snapshotOf(reportId: string) {
    const raw = await db.$queryRawUnsafe<Array<{ body: string }>>(
        `SELECT "body" FROM "ReportSnapshot" WHERE "reportId" = $1`,
        reportId,
    );
    const row = await extended.reportSnapshot.findFirstOrThrow({
        where: { reportId },
        select: { body: true, captureError: true },
    });
    return { body: row.body, e: row.captureError, rawBody: raw[0].body };
}

async function statementRecipients(actionId: string): Promise<string[]> {
    const rows = await db.$queryRawUnsafe<Array<{ r: string }>>(
        `SELECT "recipientUserId" AS r FROM "StatementOfReasons" WHERE "actionId" = $1`,
        actionId,
    );
    return rows.map((x) => x.r).sort();
}

async function brandState(tenantId: string) {
    return db.farmBrand.findUniqueOrThrow({
        where: { tenantId },
        select: { published: true, removedByModerationAt: true, projectedHandle: true },
    });
}

async function caught(fn: () => Promise<unknown>): Promise<{ code?: string }> {
    try {
        await fn();
    } catch (e) {
        return e as { code?: string };
    }
    throw new Error('expected a refusal, got none');
}

/** File an anonymous notice, as the `/f/{handle}` link does, and take it down. */
async function takeDown(handle: string) {
    const notice = await fileNotice(
        { subjectKind: 'PROFILE', subjectId: handle, reasonCode: 'SCAM_OR_FRAUD', detail: null },
        null,
    );
    const decision = await actOnNotice({
        reportId: notice.id,
        actionKind: 'CONTENT_REMOVED',
        rationale: 'Страницата предлага несъществуваща стока.',
        actor: ACTOR,
    });
    return { notice, decision };
}

describeFn('a moderator can take a public farm page down (2026-12-21)', () => {
    afterAll(async () => {
        // Tenants and users STAY: the owner-path writes audit rows and
        // `AuditLog_tenantId_fkey` is ON DELETE RESTRICT (p6-1's precedent).
        // Public rows go, so no test leaves a live page behind.
        await db.publicFarmProfile.deleteMany({ where: { handle: { in: handles } } });
        await db.$disconnect();
    }, 60_000);

    describe('capture — the PUBLISHED projection only', () => {
        it('copies what a visitor saw, and NOT a field the owner hid', async () => {
            const farm = await aPublishedFarm();
            const filed = await fileNotice(
                { subjectKind: 'PROFILE', subjectId: farm.handle, reasonCode: 'SPAM', detail: null },
                null,
            );
            const snap = await snapshotOf(filed.id);
            expect(snap.e).toBeNull();
            // The control for the queue's warning: an address that has not
            // moved is shown without one.
            const queued = (await listNotices({ status: 'RECEIVED', limit: 500 }))
                .find((n) => n.id === filed.id);
            expect(queued?.farm?.handleChanged).toBe(false);
            expect(queued?.farm?.handle).toBe(farm.handle);
            expect(snap.body).toContain('Стопанство Победа');
            expect(snap.body).toContain('Зърно от Добруджа');
            expect(snap.rawBody).toMatch(/^v[12]:/);
            // The hidden about text exists on `FarmBrand` and is absent from
            // the page — so it must be absent from the evidence too.
            expect(snap.body).not.toContain('SECRET-HIDDEN-ABOUT');
            // And the notifier learns nothing either way.
            expect(Object.keys(filed).sort()).toEqual(['id', 'status']);
        });

        it('records a page that is not live as SUBJECT_NOT_FOUND, copying nothing', async () => {
            const farm = await aPublishedFarm();
            await setFarmBrandPublication(farm.ownerCtx, false);
            const filed = await fileNotice(
                { subjectKind: 'PROFILE', subjectId: farm.handle, reasonCode: 'SPAM', detail: null },
                null,
            );
            const snap = await snapshotOf(filed.id);
            expect(snap.e).toBe('SUBJECT_NOT_FOUND');
            expect(snap.body).toBe('');
        });
    });

    describe('takedown', () => {
        it('takes the page down at commit and explains it to EVERY active owner', async () => {
            const farm = await aPublishedFarm({ owners: 2 });
            expect(await readPublicFarmProfile(farm.handle)).not.toBeNull();

            const { decision } = await takeDown(farm.handle);
            expect(decision.status).toBe('ACTIONED');

            // Gone from the public read the page renders from.
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
            const state = await brandState(farm.tenantId);
            expect(state.removedByModerationAt).toBeInstanceOf(Date);
            expect(state.projectedHandle).toBeNull();
            // The OWNER's switch is untouched — that is what a restore reads.
            expect(state.published).toBe(true);

            // Named, not counted: both owners, and NOT the editor.
            expect(await statementRecipients(decision.actionId)).toEqual([...farm.owners].sort());
            expect(await statementRecipients(decision.actionId)).not.toContain(farm.editor);
        }, 60_000);

        it('HOLDS: the owner cannot publish over it, and an edit does not bring it back', async () => {
            const farm = await aPublishedFarm();
            await takeDown(farm.handle);

            const refused = await caught(() => setFarmBrandPublication(farm.ownerCtx, true));
            expect(refused.code).toBe('FARM_BRAND_REMOVED_BY_MODERATION');
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();

            // A content edit of a published farm reprojects — and must
            // withdraw rather than republish while the hold stands.
            await updateFarmBrand(farm.ownerCtx, { tagline: 'Нов текст' });
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();

            // The editor is told why.
            expect((await readFarmBrandDraft(farm.ownerCtx))?.removedByModeration).toBe(true);
        }, 60_000);

        it('a taken-down farm is named NOWHERE else either — not in a conversation', async () => {
            const farm = await aPublishedFarm();
            // The control: while the page is up, a conversation names the farm.
            expect((await resolvePublishedFarmNames(extended, [farm.tenantId])).has(farm.tenantId)).toBe(true);

            await takeDown(farm.handle);
            // Even after the owner re-saves content under the hold.
            await updateFarmBrand(farm.ownerCtx, { tagline: 'Нов текст' });
            expect((await resolvePublishedFarmNames(extended, [farm.tenantId])).has(farm.tenantId)).toBe(false);
        }, 60_000);

        it('an owner save that RACES a takedown cannot recreate the page — the row lock serialises them', async () => {
            const farm = await aPublishedFarm();
            expect(await readPublicFarmProfile(farm.handle)).not.toBeNull();

            // A takedown in flight: the hold written and the projection gone,
            // but NOT yet committed — the window the race lives in.
            let commitTakedown!: () => void;
            const gate = new Promise<void>((r) => { commitTakedown = r; });
            let takedownWrote!: () => void;
            const wrote = new Promise<void>((r) => { takedownWrote = r; });
            const takedown = db.$transaction(async (tx) => {
                await tx.farmBrand.update({
                    where: { tenantId: farm.tenantId },
                    data: { removedByModerationAt: new Date() },
                });
                await tx.publicFarmProfile.deleteMany({ where: { handle: farm.handle } });
                await tx.farmBrand.update({
                    where: { tenantId: farm.tenantId },
                    data: { projectedHandle: null },
                });
                takedownWrote();
                await gate;
            }, { timeout: 30_000 });
            await wrote;

            // The owner saves while the takedown is open. Without the lock it
            // reads the pre-takedown row and re-creates the projection after
            // the takedown commits.
            const ownerSave = projectFarmBrand(farm.ownerCtx);
            // Give the save time to reach the lock (or, unlocked, to read).
            await new Promise((r) => setTimeout(r, 500));
            commitTakedown();
            await takedown;
            await ownerSave;

            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
            const state = await brandState(farm.tenantId);
            expect(state.removedByModerationAt).not.toBeNull();
            expect(state.projectedHandle).toBeNull();
        }, 60_000);

        it('an outsider cannot act: a farm admin who is not the platform is refused the console', async () => {
            const farm = await aPublishedFarm();
            // The reported farm's own OWNER holds `admin.manage` on their farm,
            // which is the permission the console's session door requires —
            // and it is refused by the second gate, because their farm is not
            // the platform tenant.
            expect(() => assertPlatformSupport(farm.ownerCtx)).toThrow();
            // The control: the platform tenant's admin passes the same gate.
            expect(() =>
                assertPlatformSupport(
                    makeRequestContext('ADMIN', { tenantId: 'platform', tenantSlug: 'platform-hq' }),
                ),
            ).not.toThrow();
            // And nothing about the farm changed by asking.
            expect(await readPublicFarmProfile(farm.handle)).not.toBeNull();
        });

        it('touches ONLY the named farm', async () => {
            const target = await aPublishedFarm();
            const bystander = await aPublishedFarm();
            await takeDown(target.handle);
            expect(await readPublicFarmProfile(target.handle)).toBeNull();
            expect(await readPublicFarmProfile(bystander.handle)).not.toBeNull();
            expect((await brandState(bystander.tenantId)).removedByModerationAt).toBeNull();
        }, 60_000);

        it('a notice naming no farm is refused without writing anything', async () => {
            const filed = await fileNotice(
                { subjectKind: 'PROFILE', subjectId: `nobody-${SFX}`, reasonCode: 'SPAM', detail: null },
                null,
            );
            const err = await caught(() =>
                actOnNotice({
                    reportId: filed.id,
                    actionKind: 'CONTENT_REMOVED',
                    rationale: 'x',
                    actor: ACTOR,
                }),
            );
            expect(err.code).toBe('MODERATION_SUBJECT_GONE');
            const rows = await db.$queryRawUnsafe<Array<{ n: bigint }>>(
                `SELECT COUNT(*)::bigint AS n FROM "ModerationAction" WHERE "reportId" = $1`,
                filed.id,
            );
            expect(Number(rows[0].n)).toBe(0);
        });
    });

    describe('a handle that moves — decisions act on the FARM, not the address', () => {
        function freshHandle(): string {
            const h = `ptd-${SFX}-${randomUUID().slice(0, 6)}`;
            handles.push(h);
            return h;
        }

        it('a rename between notice and decision, with the old handle RE-CLAIMED, still takes down the right farm', async () => {
            const reported = await aPublishedFarm({ owners: 2 });
            const bystander = await aPublishedFarm({ owners: 1 });
            const notice = await fileNotice(
                { subjectKind: 'PROFILE', subjectId: reported.handle, reasonCode: 'SCAM_OR_FRAUD', detail: null },
                null,
            );

            // The reported farm moves away, and the bystander takes the
            // freed address — both before anybody decides.
            const moved = freshHandle();
            await claimFarmBrandHandle(reported.ownerCtx, moved);
            await claimFarmBrandHandle(bystander.ownerCtx, reported.handle);
            expect((await readPublicFarmProfile(moved))?.displayName).toBe('Стопанство Победа');
            expect(await readPublicFarmProfile(reported.handle)).not.toBeNull();

            // The queue shows the moderator the farm the decision WILL act on,
            // at its current address, and flags that the reported address moved.
            const queued = (await listNotices({ status: 'RECEIVED', limit: 500 }))
                .find((n) => n.id === notice.id);
            expect(queued?.subjectId).toBe(reported.handle);
            expect(queued?.farm).toEqual({
                displayName: 'Стопанство Победа',
                handle: moved,
                handleChanged: true,
            });

            const decision = await actOnNotice({
                reportId: notice.id,
                actionKind: 'CONTENT_REMOVED',
                rationale: 'Страницата предлага несъществуваща стока.',
                actor: ACTOR,
            });

            // The farm the notifier saw is down, at its NEW address…
            expect(await readPublicFarmProfile(moved)).toBeNull();
            expect((await brandState(reported.tenantId)).removedByModerationAt).not.toBeNull();
            // …and the farm now holding the old address is untouched — the
            // control that a by-handle resolution would fail.
            expect((await brandState(bystander.tenantId)).removedByModerationAt).toBeNull();
            expect(await readPublicFarmProfile(reported.handle)).not.toBeNull();
            // The statements go to the reported farm's owners, not the bystander's.
            expect(await statementRecipients(decision.actionId)).toEqual([...reported.owners].sort());

            // And the restore finds the same farm again.
            const restored = await restoreRemovedContent({
                actionId: decision.actionId,
                rationale: 'Обжалването е уважено.',
                actor: ACTOR,
            });
            expect(restored.restored).toBe(true);
            expect((await readPublicFarmProfile(moved))?.displayName).toBe('Стопанство Победа');
            expect((await brandState(bystander.tenantId)).removedByModerationAt).toBeNull();
        }, 90_000);

        it('the address cannot change while the hold stands — and a restore after a forced rename still works', async () => {
            const farm = await aPublishedFarm();
            const { decision } = await takeDown(farm.handle);

            const refused = await caught(() => claimFarmBrandHandle(farm.ownerCtx, freshHandle()));
            expect(refused.code).toBe('FARM_BRAND_REMOVED_BY_MODERATION');
            // Re-submitting the held address is still the idempotent success.
            await expect(claimFarmBrandHandle(farm.ownerCtx, farm.handle)).resolves.toBeTruthy();

            // A handle changed by any other path (here, directly) must not
            // strand the decision: restore resolves by FarmBrand id.
            const moved = freshHandle();
            await db.farmBrand.update({ where: { tenantId: farm.tenantId }, data: { handle: moved } });
            const restored = await restoreRemovedContent({
                actionId: decision.actionId,
                rationale: 'Обжалването е уважено.',
                actor: ACTOR,
            });
            expect(restored.restored).toBe(true);
            expect((await readPublicFarmProfile(moved))?.displayName).toBe('Стопанство Победа');
        }, 60_000);

        it('a notice about a page that was NOT live at capture never lands on whoever publishes that address later', async () => {
            const later = freshHandle();
            const notice = await fileNotice(
                { subjectKind: 'PROFILE', subjectId: later, reasonCode: 'SPAM', detail: null },
                null,
            );
            const farm = await aPublishedFarm();
            await claimFarmBrandHandle(farm.ownerCtx, later);
            expect(await readPublicFarmProfile(later)).not.toBeNull();

            const refused = await caught(() =>
                actOnNotice({
                    reportId: notice.id,
                    actionKind: 'CONTENT_REMOVED',
                    rationale: 'Спам.',
                    actor: ACTOR,
                }),
            );
            expect(refused.code).toBe('MODERATION_SUBJECT_GONE');
            expect(await readPublicFarmProfile(later)).not.toBeNull();
            expect((await brandState(farm.tenantId)).removedByModerationAt).toBeNull();
        }, 60_000);
    });

    describe('restore', () => {
        it('brings the page back, and tells every owner', async () => {
            const farm = await aPublishedFarm({ owners: 2 });
            const { decision } = await takeDown(farm.handle);

            const restored = await restoreRemovedContent({
                actionId: decision.actionId,
                rationale: 'Обжалването е уважено.',
                actor: ACTOR,
            });
            expect(restored.restored).toBe(true);
            const page = await readPublicFarmProfile(farm.handle);
            expect(page?.displayName).toBe('Стопанство Победа');
            // The SAME allowlisted projection the owner's publish writes: the
            // hidden field stays hidden after a restore.
            expect(page?.about).toBeNull();
            expect((await brandState(farm.tenantId)).removedByModerationAt).toBeNull();
            expect(await statementRecipients(restored.restoreActionId as string)).toEqual(
                [...farm.owners].sort(),
            );
            // And the owner can publish again.
            await expect(setFarmBrandPublication(farm.ownerCtx, true)).resolves.toBeTruthy();
        }, 60_000);

        it('does NOT publish a page the owner withdrew in the meantime', async () => {
            const farm = await aPublishedFarm();
            const { decision } = await takeDown(farm.handle);
            await setFarmBrandPublication(farm.ownerCtx, false);

            const restored = await restoreRemovedContent({
                actionId: decision.actionId,
                rationale: 'Обжалването е уважено.',
                actor: ACTOR,
            });
            expect(restored.restored).toBe(true);
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
            expect((await brandState(farm.tenantId)).removedByModerationAt).toBeNull();
        }, 60_000);
    });

    describe('automatic withdrawal', () => {
        it('a SOLE owner suspended takes the page down', async () => {
            const farm = await aPublishedFarm({ owners: 1 });
            await suspendAccount({ userId: farm.owners[0], actor: ACTOR, reason: 'измама' });
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
            expect((await brandState(farm.tenantId)).published).toBe(false);
        }, 60_000);

        it('a co-owner in good standing keeps the page up — the control', async () => {
            const farm = await aPublishedFarm({ owners: 2 });
            await suspendAccount({ userId: farm.owners[0], actor: ACTOR, reason: 'измама' });
            expect(await readPublicFarmProfile(farm.handle)).not.toBeNull();
            // ...until the last unsuspended owner goes too.
            await suspendAccount({ userId: farm.owners[1], actor: ACTOR, reason: 'измама' });
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
        }, 60_000);

        it('an ADMIN cannot publish it again until the farm has an owner who can answer for it', async () => {
            const farm = await aPublishedFarm({ owners: 1 });
            const admin = await makeUser('admin');
            await addMember(farm.tenantId, admin, 'ADMIN');
            const adminCtx = makeRequestContext('ADMIN', {
                tenantId: farm.tenantId, tenantSlug: farm.tenantId, userId: admin,
            });
            // CONTROL: with the owner in good standing an ADMIN may publish.
            expect((await setFarmBrandPublication(adminCtx, true)).handle).toBe(farm.handle);

            await suspendAccount({ userId: farm.owners[0], actor: ACTOR, reason: 'измама' });
            expect((await caught(() => setFarmBrandPublication(adminCtx, true))).code).toBe('FARM_BRAND_NO_ACTIVE_OWNER');
            expect(await brandState(farm.tenantId)).toMatchObject({ published: false, projectedHandle: null });
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
            // Taking a page down is never refused.
            await expect(setFarmBrandPublication(adminCtx, false)).resolves.toMatchObject({ handle: null });

            // Another owner joins: the page may go up again.
            await addMember(farm.tenantId, await makeUser('heir'), 'OWNER');
            expect((await setFarmBrandPublication(adminCtx, true)).handle).toBe(farm.handle);
        });

        it.each([
            ['a deletion request', 'deletionRequestedAt'],
            ['an erased account', 'pseudonymisedAt'],
        ])('an owner with %s does not count as one who can answer', async (_what, column) => {
            const farm = await aPublishedFarm({ owners: 1 });
            await db.$executeRawUnsafe(`UPDATE "User" SET "${column}" = NOW() WHERE "id" = $1`, farm.owners[0]);
            expect((await caught(() => setFarmBrandPublication(farm.ownerCtx, true))).code).toBe('FARM_BRAND_NO_ACTIVE_OWNER');
        });

        it('ACCOUNT_TERMINATED of the sole owner takes the page down', async () => {
            const farm = await aPublishedFarm({ owners: 1 });
            const filed = await fileNotice(
                { subjectKind: 'PROFILE', subjectId: farm.handle, reasonCode: 'SCAM_OR_FRAUD', detail: null },
                null,
            );
            await actOnNotice({
                reportId: filed.id,
                actionKind: 'ACCOUNT_TERMINATED',
                rationale: 'повторни измами',
                actor: ACTOR,
                suspendUserId: farm.owners[0],
            });
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
        }, 60_000);

        it('soft-deleting the farm takes its page down', async () => {
            const orgId = `org-ptd-${SFX}-${randomUUID().slice(0, 6)}`;
            await db.organization.create({ data: { id: orgId, name: 'Орг', slug: orgId } });
            const farm = await aPublishedFarm({ organizationId: orgId });
            await deleteTenantUnderOrg(
                {
                    requestId: 'req-ptd',
                    userId: farm.owners[0],
                    organizationId: orgId,
                    orgSlug: orgId,
                } as unknown as Parameters<typeof deleteTenantUnderOrg>[0],
                farm.tenantId,
            );
            expect(await readPublicFarmProfile(farm.handle)).toBeNull();
            expect((await brandState(farm.tenantId)).published).toBe(false);
        }, 60_000);

        it('soft-deleting the farm withdraws its ACTIVE listings, and only those', async () => {
            const orgId = `org-ptd-${SFX}-${randomUUID().slice(0, 6)}`;
            await db.organization.create({ data: { id: orgId, name: 'Орг', slug: orgId } });
            const farm = await aPublishedFarm({ organizationId: orgId });
            const liveFarm = await aPublishedFarm({ organizationId: orgId });
            const list = async (
                sellerTenantId: string,
                sellerUserId: string,
                status: 'ACTIVE' | 'FULFILLED' | 'EXPIRED',
                suppressedForDeletionAt: Date | null = null,
            ) =>
                (await db.exchangeListing.create({
                    data: {
                        sellerTenantId, sellerUserId, status, suppressedForDeletionAt,
                        side: 'SELL', kind: 'CULTURE', commodity: 'wheat', quantityTonnes: 10,
                        regionCode: 'BG-16', regionName: 'Plovdiv', lat: 42.1, lon: 24.7,
                    },
                })).id;
            const ids = {
                active: await list(farm.tenantId, farm.owners[0], 'ACTIVE'),
                // Its seller asked to leave as well: cancelling that must not
                // bring back a listing of a deleted farm.
                leaving: await list(farm.tenantId, farm.owners[1], 'ACTIVE', new Date()),
                sold: await list(farm.tenantId, farm.owners[0], 'FULFILLED'),
                expired: await list(farm.tenantId, farm.owners[0], 'EXPIRED'),
                live: await list(liveFarm.tenantId, liveFarm.owners[0], 'ACTIVE'),
            };
            await deleteTenantUnderOrg(
                {
                    requestId: 'req-ptd-listings',
                    userId: farm.owners[0],
                    organizationId: orgId,
                    orgSlug: orgId,
                } as unknown as Parameters<typeof deleteTenantUnderOrg>[0],
                farm.tenantId,
            );
            const rows = await db.exchangeListing.findMany({
                where: { id: { in: Object.values(ids) } },
                select: { id: true, status: true },
            });
            const statusOf = Object.fromEntries(rows.map((r) => [r.id, r.status]));
            expect(Object.fromEntries(Object.entries(ids).map(([k, id]) => [k, statusOf[id]]))).toEqual({
                active: 'WITHDRAWN',
                leaving: 'WITHDRAWN',
                sold: 'FULFILLED',
                expired: 'EXPIRED',
                // CONTROL: a live farm of the same organisation keeps its own.
                live: 'ACTIVE',
            });
            await db.exchangeListing.deleteMany({ where: { id: { in: Object.values(ids) } } });
        }, 60_000);
    });
});
