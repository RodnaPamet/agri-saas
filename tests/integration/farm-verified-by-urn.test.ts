/**
 * A farm is verified by its ЕИК or by its УРН (OD76, #3862).
 *
 * A farmer who is a natural person has no ЕИК, so until now he could never be
 * verified. Everything here runs the real usecases against the database,
 * because the rules that matter are the database's: one VERIFIED claim per
 * number, whichever kind, and a claim written by the previous image.
 *
 * All numbers are made up. The ЕГН-shaped ones are found with the product's own
 * detector rather than typed in.
 */
let contactEmail: string | undefined = 'staff@example.test';
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    // `env` has no own keys, so spreading it would empty it.
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get: (target, key) =>
                key === 'DSA_CONTACT_EMAIL' ? contactEmail
                : key === 'PRIVACY_CONTACT_EMAIL' ? undefined
                : Reflect.get(target, key),
        }),
    };
});

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { CLAIM_MAIL_WAIT_MS } from '@/app-layer/usecases/farm-claim-notices';
import { createFarmForUser } from '@/app-layer/usecases/farm-creation';
import { submitFarmEik, submitFarmUrn } from '@/app-layer/usecases/farm-identity-claim';
import {
    disputeFarmClaim,
    listFarmClaims,
    reopenFarmClaim,
    verifyFarmClaim,
} from '@/app-layer/usecases/farm-identity-review';
import { getFarmProfile, upsertFarmProfile } from '@/app-layer/usecases/farm-profile';
import { isValidEik, looksLikeEgn } from '@/lib/bg-identifiers';
import { isFarmVerified, isPersonFromVerifiedFarm } from '@/lib/farm-identity/verification-status';
import { getEmailProvider, setEmailProvider, StubEmailProvider } from '@/lib/mailer';
import { logger } from '@/lib/observability/logger';
import { hashForLookup } from '@/lib/security/encryption';
import { createTenantWithDek } from '@/lib/security/tenant-key-manager';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? DB_URL }),
});
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const RUN = randomUUID().slice(0, 8);
const REVIEWER = 'user:reviewer-under-test';
const people: string[] = [];
const mail = new StubEmailProvider();
const previousProvider = getEmailProvider();

/** Per run and per case: a VERIFIED hash is unique across the whole table. */
let urnSeq = (parseInt(RUN, 16) % 90_000) * 100;
const freshUrn = () => String(20_000_000 + (urnSeq += 1));

function egnShaped(): string {
    for (let n = 7500000000; n < 7600000000; n += 1) if (looksLikeEgn(String(n))) return String(n);
    throw new Error('no ЕГН-shaped value found');
}
function freshEik(): string {
    for (let n = 300_000_000 + (urnSeq += 1) * 31; n < 999_999_999; n += 1) if (isValidEik(String(n))) return String(n);
    throw new Error('no checksum-valid ЕИК found');
}

async function person(uiLanguage: 'bg' | 'en' = 'bg') {
    const email = `urn-${randomUUID()}@example.test`;
    const { id } = await db.user.create({
        data: { email, emailHash: hashForLookup(email, 'email'), name: 'Тест', uiLanguage },
        select: { id: true },
    });
    people.push(id);
    return { id, email };
}

/** A farm with one ACTIVE owner. */
async function farm(uiLanguage: 'bg' | 'en' = 'bg') {
    const slug = `urn-${randomUUID().slice(0, 12)}`;
    const { id } = await createTenantWithDek({ name: `Стопанство ${slug}`, slug });
    const owner = await person(uiLanguage);
    await db.tenantMembership.create({ data: { tenantId: id, userId: owner.id, role: 'OWNER', status: 'ACTIVE' } });
    const as = (role: 'OWNER' | 'ADMIN' | 'EDITOR' = 'OWNER') =>
        makeRequestContext(role, { tenantId: id, tenantSlug: slug, userId: owner.id });
    return { id, slug, owner, as };
}

const claimsOf = (tenantId: string) =>
    db.farmIdentityClaim.findMany({ where: { tenantId }, orderBy: { createdAt: 'asc' } });
const urnClaimOf = (tenantId: string) =>
    db.farmIdentityClaim.findFirstOrThrow({ where: { tenantId, kind: 'URN' } });

const verifyUrn = (claimId: string, urn: string) =>
    verifyFarmClaim({ claimId, urn, documentSeen: 'DFZ_DOCUMENT', reviewedBy: REVIEWER });

/** A farm whose УРН claim staff have confirmed. */
async function verifiedByUrn() {
    const f = await farm();
    const urn = freshUrn();
    await submitFarmUrn(f.as(), { urn });
    const claim = await urnClaimOf(f.id);
    expect(await verifyUrn(claim.id, urn)).toEqual({ result: 'VERIFIED' });
    return { ...f, urn, claimId: claim.id };
}

const mailTo = (email: string) => mail.sentMessages.filter((m) => m.to === email);

describeFn('OD76: a farm verified by its УРН', () => {
    beforeAll(async () => {
        await db.$connect();
        setEmailProvider(mail);
    });
    beforeEach(() => {
        mail.sentMessages.length = 0;
        contactEmail = 'staff@example.test';
    });
    afterAll(async () => {
        setEmailProvider(previousProvider);
        await db.farmIdentityClaim.deleteMany({ where: { claimedByUserId: { in: people } } }).catch(() => undefined);
        await db.$disconnect();
    });

    describe('rows written before, and by the previous image', () => {
        it('an insert that names no kind is a claim about an ЕИК, and staff verify it as before', async () => {
            const f = await farm();
            const eik = freshEik();
            const id = `old-${randomUUID()}`;
            await db.$executeRaw`
                INSERT INTO "FarmIdentityClaim" ("id", "tenantId", "eikHash", "claimedByUserId", "updatedAt")
                VALUES (${id}, ${f.id}, ${hashForLookup(eik, 'eik')}, ${f.owner.id}, now())`;
            expect(await claimsOf(f.id)).toMatchObject([{ kind: 'EIK', documentSeen: null, status: 'PENDING' }]);
            expect(await getFarmProfile(f.as())).toMatchObject({ eikVerification: 'PENDING', urnVerification: 'NONE' });

            expect(await verifyFarmClaim({ claimId: id, eik, reviewedBy: REVIEWER })).toEqual({ result: 'VERIFIED' });
            expect(await getFarmProfile(f.as())).toMatchObject({
                eik, eikVerification: 'VERIFIED', urnVerification: 'NONE', farmVerified: true,
            });
            expect(await isFarmVerified(f.as())).toBe(true);
        });
    });

    describe('submitting', () => {
        it('files a PENDING claim, stores only a hash, and leaves the profile as it was', async () => {
            const f = await farm();
            const urn = freshUrn();
            await upsertFarmProfile(f.as(), { urn: 'РЕГ-1' });
            expect(await submitFarmUrn(f.as('ADMIN'), { urn: `${urn.slice(0, 3)} ${urn.slice(3)}\u00a0` })).toEqual({
                identityVerification: 'pending_review',
            });
            const [claim] = await claimsOf(f.id);
            expect(claim).toMatchObject({
                kind: 'URN', status: 'PENDING', eikHash: hashForLookup(urn, 'urn'), claimedByUserId: f.owner.id,
            });
            expect(JSON.stringify(claim)).not.toContain(urn);
            expect(await getFarmProfile(f.as())).toMatchObject({
                urn: 'РЕГ-1', urnVerification: 'PENDING', eikVerification: 'NONE', farmVerified: false,
            });
            expect(await isFarmVerified(f.as())).toBe(false);
        });

        it.each(['123456 7891', '20 123 456', '12345678901234567890'])('control: %s holds no ЕГН and is filed', async (urn) => {
            const f = await farm();
            await submitFarmUrn(f.as(), { urn });
            expect((await urnClaimOf(f.id)).status).toBe('PENDING');
        });

        it('is possible beside an ЕИК claim in any state, and the other way round', async () => {
            const f = await farm();
            const eik = freshEik();
            await submitFarmEik(f.as(), { eik });
            const [eikClaim] = await claimsOf(f.id);
            await disputeFarmClaim({ claimId: eikClaim.id, reason: 'проба', reviewedBy: REVIEWER });
            await submitFarmUrn(f.as(), { urn: freshUrn() });
            expect(await getFarmProfile(f.as())).toMatchObject({ eikVerification: 'DISPUTED', urnVerification: 'PENDING' });

            const g = await farm();
            await submitFarmUrn(g.as(), { urn: freshUrn() });
            await submitFarmEik(g.as(), { eik: freshEik() });
            expect((await claimsOf(g.id)).map((c) => c.kind).sort()).toEqual(['EIK', 'URN']);
        });

        it('a wrong digit can be corrected while the claim waits, in the same claim', async () => {
            const f = await farm();
            await submitFarmUrn(f.as(), { urn: freshUrn() });
            const right = freshUrn();
            await submitFarmUrn(f.as(), { urn: right });
            expect(await claimsOf(f.id)).toMatchObject([{ status: 'PENDING', eikHash: hashForLookup(right, 'urn') }]);
        });

        it('one claim when two people press at once', async () => {
            const f = await farm();
            await Promise.all([1, 2, 3].map(() => submitFarmUrn(f.as(), { urn: freshUrn() })));
            expect(await claimsOf(f.id)).toHaveLength(1);
        });

        it('not again once staff have decided, verified or disputed', async () => {
            const done = await verifiedByUrn();
            const f = await farm();
            await submitFarmUrn(f.as(), { urn: freshUrn() });
            await disputeFarmClaim({ claimId: (await urnClaimOf(f.id)).id, reason: 'проба', reviewedBy: REVIEWER });
            for (const each of [done, f]) {
                await expect(submitFarmUrn(each.as(), { urn: freshUrn() })).rejects.toMatchObject({
                    code: 'FARM_URN_ALREADY_SUBMITTED', status: 409,
                });
            }
        });

        it('gives the same answer, row and email when another farm holds the number', async () => {
            const holder = await verifiedByUrn();
            const [free, taken] = [await farm(), await farm()];
            const a = await submitFarmUrn(free.as(), { urn: freshUrn() });
            const b = await submitFarmUrn(taken.as(), { urn: holder.urn });
            expect(b).toEqual(a);
            const shape = async (f: typeof free) => {
                const { status, kind, documentSeen, disputedAt } = await urnClaimOf(f.id);
                const [m] = mailTo(f.owner.email);
                return { status, kind, documentSeen, disputedAt, text: m.text.replaceAll(f.slug, ''), replyTo: m.replyTo };
            };
            expect(await shape(taken)).toEqual(await shape(free));
            expect((await urnClaimOf(holder.id)).status).toBe('VERIFIED');
        });

        it('only by somebody who administers the farm', async () => {
            const f = await farm();
            await expect(submitFarmUrn(f.as('EDITOR'), { urn: freshUrn() })).rejects.toMatchObject({ status: 403 });
            expect(await claimsOf(f.id)).toEqual([]);
        });

        it.each([
            ['plain', (e: string) => e],
            ['with spaces', (e: string) => `${e.slice(0, 6)} ${e.slice(6)}`],
            ['inside other text', (e: string) => `ЕГН: ${e}`],
            ['after another number', (e: string) => `123456 ${e.slice(0, 6)} ${e.slice(6)}`],
            ['with a dash that is not a hyphen', (e: string) => `${e.slice(0, 6)}\u2013${e.slice(6)}`],
            ['with an underscore', (e: string) => `${e.slice(0, 6)}_${e.slice(6)}`],
            ['with an invisible space', (e: string) => `${e.slice(0, 6)}\u200b${e.slice(6)}`],
        ])('an ЕГН is refused, %s, and kept nowhere', async (_label, write) => {
            const f = await farm();
            const egn = egnShaped();
            const logs: unknown[] = [];
            const spies = (['info', 'warn', 'error', 'debug'] as const).map((level) =>
                jest.spyOn(logger, level).mockImplementation((...a: unknown[]) => void logs.push(a)));
            const refusals: unknown[] = [];
            for (const act of [
                () => submitFarmUrn(f.as(), { urn: write(egn) }),
                () => upsertFarmProfile(f.as(), { urn: write(egn) }),
                () => createFarmForUser(
                    { requestId: 'r', userId: f.owner.id, userEmail: f.owner.email },
                    { name: `Отказ ${RUN}`, urn: write(egn) },
                ),
            ]) {
                refusals.push(await act().then(() => 'accepted', (e) => e));
            }
            spies.forEach((s) => s.mockRestore());
            for (const r of refusals) {
                expect(r).toMatchObject({ code: 'URN_LOOKS_LIKE_EGN', status: 400 });
                expect(`${JSON.stringify(r)}${(r as Error).message}`).not.toContain(egn.slice(0, 6));
            }
            expect(JSON.stringify(logs)).not.toContain(egn.slice(0, 6));
            expect(await claimsOf(f.id)).toEqual([]);
            expect((await getFarmProfile(f.as())).urn).toBeNull();
            expect(await db.farmIdentityClaim.count({ where: { eikHash: hashForLookup(egn, 'urn') } })).toBe(0);
            // Refused before the farm was made, not after.
            expect(await db.tenantMembership.count({ where: { userId: f.owner.id } })).toBe(1);
        });

        it.each(['12', 'АБ-1234', '1'.repeat(21)])('%s is not a УРН', async (urn) => {
            const f = await farm();
            await expect(submitFarmUrn(f.as(), { urn })).rejects.toMatchObject({ code: 'URN_INVALID', status: 400 });
            expect(await claimsOf(f.id)).toEqual([]);
        });
    });

    describe('creating a farm with a УРН', () => {
        it('files it with the same answer as an ЕИК, and both can be given', async () => {
            const p = await person();
            const urn = freshUrn();
            const only = await createFarmForUser(
                { requestId: 'r', userId: p.id, userEmail: p.email }, { name: `С УРН ${RUN}`, urn },
            );
            expect(only.identityVerification).toBe('pending_review');
            expect(await claimsOf(only.farm.id)).toMatchObject([
                { kind: 'URN', status: 'PENDING', eikHash: hashForLookup(urn, 'urn') },
            ]);
            expect(mailTo(p.email)).toHaveLength(1);

            const q = await person();
            const both = await createFarmForUser(
                { requestId: 'r', userId: q.id, userEmail: q.email },
                { name: `С двата ${RUN}`, eik: freshEik(), urn: freshUrn() },
            );
            expect(both.identityVerification).toBe('pending_review');
            expect((await claimsOf(both.farm.id)).map((c) => c.kind).sort()).toEqual(['EIK', 'URN']);
        });

        it('without either is still not_requested, and sends nothing', async () => {
            const p = await person();
            const r = await createFarmForUser(
                { requestId: 'r', userId: p.id, userEmail: p.email }, { name: `Без ${RUN}`, urn: ' ' },
            );
            expect(r.identityVerification).toBe('not_requested');
            expect(mailTo(p.email)).toEqual([]);
        });
    });

    describe('the email that asks for the document', () => {
        it('goes to the submitter, says to cover the ЕГН, and a reply reaches staff', async () => {
            const f = await farm('en');
            const urn = freshUrn();
            await submitFarmUrn(f.as(), { urn });
            const [m, ...rest] = mailTo(f.owner.email);
            expect(rest).toEqual([]);
            expect(m.replyTo).toBe('staff@example.test');
            expect(m.text).toMatch(/reply/i);
            expect(m.text).toMatch(/cover/i);
            expect(m.text).not.toContain(urn);
            // The same number again is the same request: no second email.
            await submitFarmUrn(f.as(), { urn });
            expect(mailTo(f.owner.email)).toHaveLength(1);
        });

        it('promises no reply address where none is configured', async () => {
            contactEmail = undefined;
            const f = await farm('en');
            await submitFarmUrn(f.as(), { urn: freshUrn() });
            const [m] = mailTo(f.owner.email);
            expect(m.replyTo).toBeUndefined();
            expect(m.text).not.toMatch(/reply/i);
            expect(m.text).not.toContain('@');
            expect(m.text).toMatch(/cover/i);
        });
    });

    describe('staff verify it', () => {
        it('with the number they read and the kind of document, which is all that is kept of it', async () => {
            const f = await farm();
            const urn = freshUrn();
            await upsertFarmProfile(f.as(), { urn: 'друго', settlement: 'с. Пример' });
            const before = await getFarmProfile(f.as());
            await submitFarmUrn(f.as(), { urn });
            const claim = await urnClaimOf(f.id);
            expect(await verifyFarmClaim({
                claimId: claim.id, urn: ` ${urn} `, documentSeen: 'REGISTRATION_CARD', reviewedBy: REVIEWER,
            })).toEqual({ result: 'VERIFIED' });

            expect(await urnClaimOf(f.id)).toMatchObject({ status: 'VERIFIED', documentSeen: 'REGISTRATION_CARD' });
            expect(await getFarmProfile(f.as())).toMatchObject({
                urn, settlement: 'с. Пример',
                urnVerification: 'VERIFIED', eikVerification: 'NONE', farmVerified: true,
                // The row changed, so an editor still open is told so.
                version: before.version + 1,
            });
            // Encrypted at rest, as the ЕИК a review writes is.
            const [raw] = await db.$queryRaw<{ urn: string }[]>`SELECT "urn" FROM "FarmProfile" WHERE "tenantId" = ${f.id}`;
            expect(raw.urn).toMatch(/^v[12]:/);
            // Every reader of «verified» goes by the claim's state, not its kind.
            expect(await isFarmVerified(f.as())).toBe(true);
            expect(await isPersonFromVerifiedFarm(f.owner.id)).toBe(true);

            const [entry] = await db.auditLog.findMany({
                where: { tenantId: f.id, entityId: claim.id, actorType: 'PLATFORM_ADMIN' },
            });
            expect(entry.detailsJson).toMatchObject({
                outcome: 'VERIFIED', kind: 'URN', documentSeen: 'REGISTRATION_CARD', reviewedBy: REVIEWER,
            });
            expect(JSON.stringify(entry)).not.toContain(urn);
        });

        it('and nothing moves for a wrong number, a wrong kind, or an ЕГН', async () => {
            const f = await farm();
            const urn = freshUrn();
            await submitFarmUrn(f.as(), { urn });
            await submitFarmEik(f.as(), { eik: freshEik() });
            const claims = await claimsOf(f.id);
            const urnClaim = claims.find((c) => c.kind === 'URN')!;
            const eikClaim = claims.find((c) => c.kind === 'EIK')!;
            expect(await verifyUrn(urnClaim.id, freshUrn())).toEqual({ result: 'URN_MISMATCH' });
            expect(await verifyUrn(urnClaim.id, 'x')).toEqual({ result: 'URN_INVALID' });
            expect(await verifyUrn(urnClaim.id, egnShaped())).toEqual({ result: 'URN_LOOKS_LIKE_EGN' });
            expect(await verifyUrn(eikClaim.id, urn)).toEqual({ result: 'WRONG_NUMBER_KIND' });
            expect(await verifyFarmClaim({ claimId: urnClaim.id, eik: freshEik(), reviewedBy: REVIEWER }))
                .toEqual({ result: 'WRONG_NUMBER_KIND' });
            expect((await claimsOf(f.id)).map((c) => c.status)).toEqual(['PENDING', 'PENDING']);
            expect(await isFarmVerified(f.as())).toBe(false);
        });

        it('a УРН typed into the profile verifies nothing by itself', async () => {
            const f = await farm();
            await upsertFarmProfile(f.as(), { urn: freshUrn() });
            expect(await getFarmProfile(f.as())).toMatchObject({ urnVerification: 'NONE', farmVerified: false });
            expect(await isFarmVerified(f.as())).toBe(false);
        });

        it('a second farm with the same number is DISPUTED, and the first is untouched', async () => {
            const holder = await verifiedByUrn();
            const f = await farm();
            await submitFarmUrn(f.as(), { urn: holder.urn });
            expect(await verifyUrn((await urnClaimOf(f.id)).id, holder.urn)).toEqual({ result: 'DISPUTED_COLLISION' });
            const lost = await urnClaimOf(f.id);
            expect(lost.status).toBe('DISPUTED');
            // Nothing is claimed to have been verified by a document.
            expect(lost.documentSeen).toBeNull();
            expect(await getFarmProfile(f.as())).toMatchObject({ urn: null, urnVerification: 'DISPUTED', farmVerified: false });
            expect((await urnClaimOf(holder.id)).status).toBe('VERIFIED');
        });

        it('two farms verified with one number at the same moment: exactly one wins', async () => {
            const urn = freshUrn();
            const farms = await Promise.all([farm(), farm(), farm()]);
            for (const f of farms) await submitFarmUrn(f.as(), { urn });
            const ids = await Promise.all(farms.map(async (f) => (await urnClaimOf(f.id)).id));
            const results = (await Promise.all(ids.map((id) => verifyUrn(id, urn)))).map((r) => r.result);
            expect(results.sort()).toEqual(['DISPUTED_COLLISION', 'DISPUTED_COLLISION', 'VERIFIED']);
            expect(await db.farmIdentityClaim.count({ where: { eikHash: hashForLookup(urn, 'urn'), status: 'VERIFIED' } })).toBe(1);
        });

        it('two reviewers on one claim at the same moment: one verifies, the farm is told once', async () => {
            const f = await farm();
            const urn = freshUrn();
            await submitFarmUrn(f.as(), { urn });
            mail.sentMessages.length = 0;
            const { id } = await urnClaimOf(f.id);
            const results = (await Promise.all([verifyUrn(id, urn), verifyUrn(id, urn)])).map((r) => r.result);
            expect(results.sort()).toEqual(['ALREADY_VERIFIED', 'VERIFIED']);
            expect(mailTo(f.owner.email)).toHaveLength(1);
        });

        it('the same digits as an ЕИК and as a УРН are two numbers', async () => {
            const digits = freshEik();
            const [byEik, byUrn] = [await farm(), await farm()];
            await submitFarmEik(byEik.as(), { eik: digits });
            await submitFarmUrn(byUrn.as(), { urn: digits });
            const eikClaim = (await claimsOf(byEik.id))[0];
            expect(await verifyFarmClaim({ claimId: eikClaim.id, eik: digits, reviewedBy: REVIEWER })).toEqual({ result: 'VERIFIED' });
            expect(await verifyUrn((await urnClaimOf(byUrn.id)).id, digits)).toEqual({ result: 'VERIFIED' });
        });
    });

    describe('after that the profile form no longer changes the УРН', () => {
        it('refuses another value and an empty one, accepts the same one, and saves the rest', async () => {
            const f = await verifiedByUrn();
            for (const urn of ['другo 1', null, '']) {
                await expect(upsertFarmProfile(f.as(), { urn, settlement: 'не' })).rejects.toMatchObject({
                    code: 'FARM_PROFILE_URN_NOT_EDITABLE', status: 400,
                });
            }
            // The phone sends every field back on every save.
            const saved = await upsertFarmProfile(f.as(), { urn: f.urn, settlement: 'с. Пример' });
            expect(saved).toMatchObject({ urn: f.urn, settlement: 'с. Пример', urnVerification: 'VERIFIED' });
            expect((await upsertFarmProfile(f.as(), { settlement: 'с. Друго' })).urn).toBe(f.urn);
        });

        it('and before it, it stays as free as it was', async () => {
            const f = await farm();
            await submitFarmUrn(f.as(), { urn: freshUrn() });
            for (const urn of ['УРН-1/а', null]) {
                expect((await upsertFarmProfile(f.as(), { urn })).urn).toBe(urn);
            }
        });

        it('a stored value that looks like an ЕГН can still be sent back unchanged', async () => {
            // Typed before the check existed. Refusing the echo would stop
            // every save from the phone until the field is cleared.
            const f = await farm();
            const egn = egnShaped();
            await db.farmProfile.create({ data: { tenantId: f.id, urn: egn } });
            expect(await upsertFarmProfile(f.as(), { urn: egn, settlement: 'с. Пример' })).toMatchObject({ settlement: 'с. Пример' });
            expect((await upsertFarmProfile(f.as(), { urn: null })).urn).toBeNull();
        });

        it('a save racing the verification never leaves a verified farm with another number', async () => {
            for (let i = 0; i < 5; i += 1) {
                const f = await farm();
                const urn = freshUrn();
                await upsertFarmProfile(f.as(), { urn: 'старо' });
                await submitFarmUrn(f.as(), { urn });
                const { id } = await urnClaimOf(f.id);
                await Promise.allSettled([
                    verifyUrn(id, urn),
                    ...['a', 'b', 'c'].map((v) => upsertFarmProfile(f.as(), { urn: v })),
                ]);
                expect(await getFarmProfile(f.as())).toMatchObject({ urn, urnVerification: 'VERIFIED' });
            }
        });
    });

    describe('the farm is told what came of it', () => {
        it('every OWNER, in their own language, in the bell and by email', async () => {
            const f = await farm('bg');
            const [second, admin, former] = [await person('en'), await person('bg'), await person('bg')];
            await db.tenantMembership.createMany({
                data: [
                    { tenantId: f.id, userId: second.id, role: 'OWNER', status: 'ACTIVE' },
                    { tenantId: f.id, userId: admin.id, role: 'ADMIN', status: 'ACTIVE' },
                    { tenantId: f.id, userId: former.id, role: 'OWNER', status: 'DEACTIVATED' },
                ],
            });
            const urn = freshUrn();
            await submitFarmUrn(f.as(), { urn });
            mail.sentMessages.length = 0;
            await verifyUrn((await urnClaimOf(f.id)).id, urn);

            const bells = await db.notification.findMany({ where: { tenantId: f.id } });
            expect(bells.map((b) => b.userId).sort()).toEqual([f.owner.id, second.id].sort());
            expect(bells.find((b) => b.userId === f.owner.id)!.title).toMatch(/УРН/);
            expect(bells.find((b) => b.userId === second.id)!.message).toMatch(/confirmed/i);
            expect(bells.every((b) => b.linkUrl === `/t/${f.slug}/admin/farm-profile`)).toBe(true);
            expect(mail.sentMessages.map((m) => m.to).sort()).toEqual([f.owner.email, second.email].sort());
            // Not what was not checked.
            expect(JSON.stringify([bells, mail.sentMessages])).not.toMatch(/ЕИК|EIK/);
            expect(JSON.stringify([bells, mail.sentMessages])).not.toContain(urn);
        });

        it('a collision and a reviewer’s refusal read the same, and neither names another farm', async () => {
            const holder = await verifiedByUrn();
            const [collided, refused] = [await farm('en'), await farm('en')];
            await submitFarmUrn(collided.as(), { urn: holder.urn });
            await submitFarmUrn(refused.as(), { urn: freshUrn() });
            mail.sentMessages.length = 0;
            await verifyUrn((await urnClaimOf(collided.id)).id, holder.urn);
            const reason = 'вътрешна бележка';
            await disputeFarmClaim({ claimId: (await urnClaimOf(refused.id)).id, reason, reviewedBy: REVIEWER });
            const read = (f: typeof refused) => {
                const [m, ...rest] = mailTo(f.owner.email);
                expect(rest).toEqual([]);
                return { subject: m.subject.replaceAll(f.slug, ''), text: m.text.replaceAll(f.slug, ''), replyTo: m.replyTo };
            };
            expect(read(collided)).toEqual(read(refused));
            expect(read(refused).text).toContain('staff@example.test');
            expect(JSON.stringify(mail.sentMessages)).not.toMatch(new RegExp(`${reason}|another farm|${holder.slug}`));
        });

        it('about an ЕИК too, which says ЕИК', async () => {
            const f = await farm('bg');
            const eik = freshEik();
            await submitFarmEik(f.as(), { eik });
            await verifyFarmClaim({ claimId: (await claimsOf(f.id))[0].id, eik, reviewedBy: REVIEWER });
            const [m] = mailTo(f.owner.email);
            expect(m.subject).toMatch(/ЕИК/);
            expect(m.subject + m.text).not.toMatch(/УРН/);
        });

        it('a mail server that is down undoes nothing', async () => {
            const f = await farm();
            const urn = freshUrn();
            setEmailProvider({ send: async () => { throw new Error('down'); } });
            try {
                await submitFarmUrn(f.as(), { urn });
                expect(await verifyUrn((await urnClaimOf(f.id)).id, urn)).toEqual({ result: 'VERIFIED' });
            } finally {
                setEmailProvider(mail);
            }
            expect((await urnClaimOf(f.id)).status).toBe('VERIFIED');
        });

        it('and one that never answers does not hold up the person who submits', async () => {
            const f = await farm();
            setEmailProvider({ send: () => new Promise<never>(() => undefined) });
            const started = Date.now();
            try {
                await submitFarmUrn(f.as(), { urn: freshUrn() });
            } finally {
                setEmailProvider(mail);
            }
            // The control: it did wait for the email, only not for ever.
            expect(Date.now() - started).toBeGreaterThanOrEqual(CLAIM_MAIL_WAIT_MS - 50);
            expect((await urnClaimOf(f.id)).status).toBe('PENDING');
        });
    });

    describe('staff take a disputed claim back to waiting', () => {
        it('with a reason, recorded under their name, and it can then be corrected and verified', async () => {
            const f = await farm();
            await submitFarmUrn(f.as(), { urn: freshUrn() });
            const { id } = await urnClaimOf(f.id);
            await disputeFarmClaim({ claimId: id, reason: 'друг номер', reviewedBy: REVIEWER });
            expect(await reopenFarmClaim({ claimId: id, reason: 'грешка при въвеждане', reviewedBy: REVIEWER }))
                .toEqual({ result: 'REOPENED' });
            expect(await urnClaimOf(f.id)).toMatchObject({ status: 'PENDING', disputedAt: null });

            const entries = await db.auditLog.findMany({
                where: { tenantId: f.id, entityId: id, actorType: 'PLATFORM_ADMIN' }, orderBy: { createdAt: 'asc' },
            });
            expect(entries.at(-1)!.detailsJson).toMatchObject({
                outcome: 'REOPENED', reason: 'грешка при въвеждане', reviewedBy: REVIEWER,
            });

            const right = freshUrn();
            await submitFarmUrn(f.as(), { urn: right });
            expect(await verifyUrn(id, right)).toEqual({ result: 'VERIFIED' });
        });

        it('an ЕИК with a wrong digit too: the farm corrects it itself and is verified (#3862)', async () => {
            const f = await farm();
            const right = freshEik();
            await submitFarmEik(f.as(), { eik: freshEik() });
            const [{ id }] = await claimsOf(f.id);
            await disputeFarmClaim({ claimId: id, reason: 'друг номер', reviewedBy: REVIEWER });
            await expect(submitFarmEik(f.as(), { eik: right })).rejects.toMatchObject({ code: 'FARM_EIK_ALREADY_SUBMITTED' });
            await reopenFarmClaim({ claimId: id, reason: 'сгрешена цифра', reviewedBy: REVIEWER });
            await submitFarmEik(f.as(), { eik: right });
            expect(await verifyFarmClaim({ claimId: id, eik: right, reviewedBy: REVIEWER })).toEqual({ result: 'VERIFIED' });
            expect(await getFarmProfile(f.as())).toMatchObject({ eik: right, eikVerification: 'VERIFIED' });
        });

        it('and not a waiting one, a missing one, or a confirmed ЕИК', async () => {
            const f = await farm();
            await submitFarmUrn(f.as(), { urn: freshUrn() });
            const reopen = (claimId: string) => reopenFarmClaim({ claimId, reason: 'проба', reviewedBy: REVIEWER });
            expect(await reopen((await urnClaimOf(f.id)).id)).toEqual({ result: 'NOT_DISPUTED' });
            expect(await reopen('no-such-claim')).toEqual({ result: 'NOT_FOUND' });

            const g = await farm();
            const eik = freshEik();
            await submitFarmEik(g.as(), { eik });
            const [{ id }] = await claimsOf(g.id);
            await verifyFarmClaim({ claimId: id, eik, reviewedBy: REVIEWER });
            expect(await reopen(id)).toEqual({ result: 'NOT_DISPUTED' });
            expect(await getFarmProfile(g.as())).toMatchObject({ eik, eikVerification: 'VERIFIED' });
        });
    });

    describe('staff withdraw a confirmed УРН', () => {
        const withdraw = (claimId: string) =>
            reopenFarmClaim({ claimId, reason: 'подправен документ', reviewedBy: REVIEWER });

        it('the farm is no longer verified, the number leaves its profile, and it can type one again', async () => {
            const f = await verifiedByUrn();
            const { version } = await getFarmProfile(f.as());
            expect(await withdraw(f.claimId)).toEqual({ result: 'WITHDRAWN' });

            expect(await urnClaimOf(f.id)).toMatchObject({ status: 'PENDING', verifiedAt: null, documentSeen: null });
            expect(await getFarmProfile(f.as())).toMatchObject({
                urn: null, urnVerification: 'PENDING', farmVerified: false, version: version + 1,
            });
            expect(await isFarmVerified(f.as())).toBe(false);
            expect((await upsertFarmProfile(f.as(), { urn: 'друго 1' })).urn).toBe('друго 1');

            const entry = await db.auditLog.findFirstOrThrow({
                where: { tenantId: f.id, entityId: f.claimId, actorType: 'PLATFORM_ADMIN' }, orderBy: { createdAt: 'desc' },
            });
            expect(entry.detailsJson).toMatchObject({ outcome: 'WITHDRAWN', reason: 'подправен документ', reviewedBy: REVIEWER });
        });

        it('the farmer whose number it is can then be verified', async () => {
            const holder = await verifiedByUrn();
            const real = await farm();
            await submitFarmUrn(real.as(), { urn: holder.urn });
            const { id } = await urnClaimOf(real.id);
            expect(await verifyUrn(id, holder.urn)).toEqual({ result: 'DISPUTED_COLLISION' });

            await withdraw(holder.claimId);
            await disputeFarmClaim({ claimId: holder.claimId, reason: 'не е негов', reviewedBy: REVIEWER });
            await reopenFarmClaim({ claimId: id, reason: 'номерът е негов', reviewedBy: REVIEWER });
            expect(await verifyUrn(id, holder.urn)).toEqual({ result: 'VERIFIED' });
            expect(await isFarmVerified(real.as())).toBe(true);
            expect(await isFarmVerified(holder.as())).toBe(false);
        });

        it('once when two reviewers press together, and the owners are told once', async () => {
            const f = await verifiedByUrn();
            mail.sentMessages.length = 0;
            const results = (await Promise.all([withdraw(f.claimId), withdraw(f.claimId)])).map((r) => r.result);
            expect(results.sort()).toEqual(['NOT_DISPUTED', 'WITHDRAWN']);
            const [m, ...rest] = mailTo(f.owner.email);
            expect(rest).toEqual([]);
            expect(m.subject).toMatch(/УРН/);
            expect(m.text).toContain('вече не важи');
            expect(m.text).toContain('staff@example.test');
            expect(m.text).not.toMatch(new RegExp(`${f.urn}|подправен`));
        });
    });

    it('an ЕГН in a reviewer’s reason is refused, and reaches neither the claim nor the audit trail', async () => {
        const f = await farm();
        await submitFarmUrn(f.as(), { urn: freshUrn() });
        const { id } = await urnClaimOf(f.id);
        const egn = egnShaped();
        const withEgn = { claimId: id, reason: `на документа пише ${egn.slice(0, 6)} ${egn.slice(6)}`, reviewedBy: REVIEWER };
        expect(await disputeFarmClaim(withEgn)).toEqual({ result: 'REASON_LOOKS_LIKE_EGN' });
        expect((await urnClaimOf(f.id)).status).toBe('PENDING');
        await disputeFarmClaim({ ...withEgn, reason: 'друго име' });
        expect(await reopenFarmClaim(withEgn)).toEqual({ result: 'REASON_LOOKS_LIKE_EGN' });
        expect((await urnClaimOf(f.id)).status).toBe('DISPUTED');
        const trail = JSON.stringify(await db.auditLog.findMany({ where: { tenantId: f.id } }));
        expect(trail).toContain('друго име');
        expect(trail).not.toContain(egn.slice(0, 6));
    });

    it('the queue says what kind of number, and how to reach the farm, but never the number', async () => {
        const f = await farm();
        const urn = freshUrn();
        const colleague = await person();
        await db.tenantMembership.create({ data: { tenantId: f.id, userId: colleague.id, role: 'ADMIN', status: 'ACTIVE' } });
        await submitFarmUrn(makeRequestContext('ADMIN', { tenantId: f.id, tenantSlug: f.slug, userId: colleague.id }), { urn });
        const { id, eikHash } = await urnClaimOf(f.id);
        // First in the queue, whatever other suites have left in it.
        await db.farmIdentityClaim.update({ where: { id }, data: { createdAt: new Date('2001-01-01') } });
        const listed = await listFarmClaims({ status: 'PENDING', before: new Date('2001-01-02') });
        const row = listed.find((c) => c.tenantId === f.id);
        expect(row).toMatchObject({
            kind: 'URN',
            documentSeen: null,
            claimant: { name: 'Тест', email: colleague.email },
            owners: [{ name: 'Тест', email: f.owner.email }],
        });
        expect(JSON.stringify(row)).not.toContain(eikHash);
        expect(JSON.stringify(row)).not.toContain(urn);
    });
});
