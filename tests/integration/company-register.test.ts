/**
 * The company names of the Търговски регистър on our side (OD21, #3862): the
 * import, the answer while somebody types a number, and the staff console.
 *
 * Against the database, because what matters is the database's: a failed import
 * leaves the old names, and a sole trader cannot be stored at all. Companies and
 * numbers are made up.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { NextRequest } from 'next/server';

import { POST as eikCheck } from '@/app/api/public/eik-check/route';
import { findRegisteredCompany } from '@/app-layer/usecases/company-register';
import { companyRegisterStatus, importCompanyRegister } from '@/app-layer/usecases/company-register-import';
import { createFarmForUser } from '@/app-layer/usecases/farm-creation';
import { submitFarmEik } from '@/app-layer/usecases/farm-identity-claim';
import { listFarmClaims, verifyFarmClaim } from '@/app-layer/usecases/farm-identity-review';
import { companyLine, headerLine, lastLine, type CompanyRecord } from '@/lib/company-register/format';
import { hashForLookup } from '@/lib/security/encryption';
import { madeUpEiks } from '../helpers/eik';
import { makeRequestContext } from '../helpers/make-context';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
/** Without the app's encryption, so it sees what is stored. */
const raw = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL ?? DB_URL }) });

const [A, B, C, D] = madeUpEiks(4, 999_100_000 + (parseInt(randomUUID().slice(0, 4), 16) % 800) * 1000);
const company = (eik: string, name: string, over: Partial<CompanyRecord> = {}): CompanyRecord =>
    ({ eik, name, legalForm: 'EOOD', status: 'N', asOf: '2026-11-17', ...over });

let dir: string;
const people: string[] = [];
const farms: string[] = [];

function file(companies: CompanyRecord[], { through = '2026-11-18', end = lastLine(companies.length) as string | null } = {}) {
    const lines = [headerLine({ through, files: 1 }), ...companies.map(companyLine), ...(end === null ? [] : [end])];
    const path = join(dir, `${randomUUID()}.gz`);
    writeFileSync(path, gzipSync(`${lines.join('\n')}\n`));
    return path;
}
const held = async () =>
    Object.fromEntries((await raw.registeredCompany.findMany({ orderBy: { eik: 'asc' } })).map((r) => [r.eik, r.name]));

async function registryName(eik: string) {
    const res = await eikCheck(new NextRequest('http://localhost/api/public/eik-check', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ eik }),
    }) as never, { params: Promise.resolve({}) } as never);
    return res.json();
}

async function farm(eik?: string) {
    const email = `register-${randomUUID()}@example.test`;
    const { id: userId } = await raw.user.create({
        data: { email, emailHash: hashForLookup(email, 'email'), name: 'Тест' }, select: { id: true },
    });
    people.push(userId);
    const made = await createFarmForUser(
        { userId, userEmail: email, requestId: randomUUID() }, { name: `Ферма ${randomUUID().slice(0, 6)}`, eik },
    );
    const { id: tenantId } = await raw.tenant.findUniqueOrThrow({ where: { slug: made.farm.slug }, select: { id: true } });
    farms.push(tenantId);
    return { tenantId, userId, ctx: makeRequestContext('OWNER', { tenantId, userId }) };
}
const claimOf = async (tenantId: string) =>
    (await listFarmClaims({ limit: 200 })).find((c) => c.tenantId === tenantId);

describeFn('company names from the register', () => {
    beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'company-import-')); });
    beforeEach(async () => {
        await raw.registeredCompany.deleteMany();
        await raw.farmIdentityClaim.deleteMany({ where: { tenantId: { in: farms } } });
    });
    afterAll(async () => {
        rmSync(dir, { recursive: true, force: true });
        await raw.registeredCompany.deleteMany();
        await raw.farmIdentityClaim.deleteMany({ where: { tenantId: { in: farms } } });
        await raw.$disconnect();
    });

    describe('the import', () => {
        it('replaces the copy, and the same file again changes nothing', async () => {
            await importCompanyRegister(file([company(A, 'ЕДНО'), company(B, 'ДВЕ')]));
            const next = file([company(A, 'ЕДНО НОВО'), company(B, 'ДВЕ'), company(C, 'ТРИ')]);
            expect(await importCompanyRegister(next)).toMatchObject({ companies: 3, changed: 2, removed: 0 });
            expect(await held()).toEqual({ [A]: 'ЕДНО НОВО', [B]: 'ДВЕ', [C]: 'ТРИ' });
            expect(await importCompanyRegister(next)).toMatchObject({ companies: 3, changed: 0, removed: 0 });
            expect(await companyRegisterStatus()).toMatchObject({ companies: 3, latest: '2026-11-17' });
        });

        it('removes a company the file no longer has', async () => {
            await importCompanyRegister(file([company(A, 'ЕДНО'), company(B, 'ДВЕ')]));
            expect(await importCompanyRegister(file([company(B, 'ДВЕ')]), { force: true })).toMatchObject({ removed: 1 });
            expect(await held()).toEqual({ [B]: 'ДВЕ' });
        });

        it.each<[string, () => string, string | undefined]>([
            ['cut short', () => file([company(A, 'НОВО')], { end: null }), 'CUT_SHORT'],
            ['a count that does not match', () => file([company(A, 'НОВО')], { end: lastLine(2) }), 'CUT_SHORT'],
            ['empty', () => file([]), 'CUT_SHORT'],
            ['a sole trader in it', () => file([company(A, 'НОВО'), company(B, 'ИМЕНКО', { legalForm: 'ET' })]), 'COMPANY_NOT_ALLOWED'],
            ['one number twice', () => file([company(A, 'НОВО'), company(A, 'ПАК')]), undefined],
            ['older than the copy', () => file([company(A, 'НОВО'), company(B, 'НОВО', { asOf: '2020-01-01' })], { through: '2020-01-02' }), 'OLDER_FILE'],
            ['far fewer companies', () => file([company(A, 'НОВО')]), 'FAR_FEWER'],
            ['not gzip', () => { const p = join(dir, 'plain'); writeFileSync(p, 'not a gzip file at all'); return p; }, 'Z_DATA_ERROR'],
            ['gzip that ends early', () => {
                const p = join(dir, 'half.gz');
                const whole = gzipSync([headerLine({ through: '2026-11-18', files: 1 }), companyLine(company(A, 'НОВО')), lastLine(1)].join('\n'));
                writeFileSync(p, whole.subarray(0, whole.length - 12));
                return p;
            }, 'Z_BUF_ERROR'],
            ['no such file', () => join(dir, 'missing.gz'), 'ENOENT'],
        ])('%s: refused, and the old names stay', async (_what, make, code) => {
            await importCompanyRegister(file([company(A, 'СТАРО'), company(B, 'СТАРО')]));
            const failure = await importCompanyRegister(make()).catch((err: { code?: string }) => err);
            // Not `instanceof Error`: zlib's and fs's come from outside jest's realm.
            expect(failure).toHaveProperty('message');
            if (code) expect(failure).toMatchObject({ code });
            expect(await held()).toEqual({ [A]: 'СТАРО', [B]: 'СТАРО' });
        });

        it('more than one batch goes in whole', async () => {
            const many = madeUpEiks(12_001, 999_000_000 - 200_000).map((eik) => company(eik, 'МНОГО'));
            await importCompanyRegister(file(many));
            expect(await raw.registeredCompany.count()).toBe(12_001);
        });
    });

    it('the database itself refuses a sole trader, and hides the table from a farm’s session', async () => {
        await expect(raw.registeredCompany.create({
            data: { eik: A, name: 'ИМЕНКО', legalForm: 'ET', asOf: new Date('2026-01-01') },
        })).rejects.toThrow();
        await importCompanyRegister(file([company(A, 'ЕДНО')]));
        const seen = await raw.$transaction(async (tx) => {
            await tx.$executeRaw`SET LOCAL ROLE app_user`;
            return tx.registeredCompany.count();
        });
        expect(seen).toBe(0);
        expect(await raw.registeredCompany.count()).toBe(1);
    });

    it('says when the register has closed the company, and from which day the name is', async () => {
        await importCompanyRegister(file([company(A, 'ЕДНО'), company(B, 'ДВЕ', { status: 'C' })]));
        expect(await findRegisteredCompany(A)).toEqual({ name: 'ЕДНО ЕООД', closed: false, asOf: new Date('2026-11-17') });
        expect(await findRegisteredCompany(B)).toMatchObject({ closed: true });
        expect(await findRegisteredCompany(C)).toBeNull();
    });

    it('while typing: the name, and one answer for every number without one', async () => {
        await importCompanyRegister(file([company(A, 'ЕДНО')]));
        expect(await registryName(A)).toEqual({ valid: true, looksLikeEgn: false, registryName: 'ЕДНО ЕООД' });
        // B was never in a file. C stands for a sole trader, who never reaches one.
        expect(await registryName(B)).toEqual(await registryName(C));
        expect((await registryName(B)).registryName).toBeNull();
    });

    describe('beside a claim', () => {
        it('the name is there from the start, and staff still have to type the right number', async () => {
            await importCompanyRegister(file([company(A, 'ЕДНО', { status: 'C' })]));
            const { tenantId } = await farm(A);
            const claim = await claimOf(tenantId);
            expect(claim?.registeredCompany).toEqual({ name: 'ЕДНО ЕООД', closed: true, asOf: new Date('2026-11-17') });
            expect(claim?.status).toBe('PENDING');
            expect(JSON.stringify(claim)).not.toMatch(new RegExp(`${A}|eikHash`));
            expect(await verifyFarmClaim({ claimId: claim!.id, reviewedBy: 'user:x', eik: B })).toEqual({ result: 'EIK_MISMATCH' });

            // The name leads back to the number, so it is not stored in the open.
            const stored = await raw.farmClaimRegisterEntry.findUniqueOrThrow({ where: { claimId: claim!.id } });
            expect(stored.name).toMatch(/^v2:/);
            const trail = await raw.auditLog.findMany({ where: { OR: [{ tenantId }, { entityId: claim!.id }] } });
            expect(JSON.stringify(trail)).not.toContain('ЕДНО');

            expect(await verifyFarmClaim({ claimId: claim!.id, reviewedBy: 'user:x', eik: A })).toEqual({ result: 'VERIFIED' });
        });

        it('leaves no line in the farm’s own audit log, with a name or without one', async () => {
            const lines = (tenantId: string) =>
                raw.auditLog.count({ where: { tenantId, entity: 'FarmClaimRegisterEntry' } });
            const { tenantId, ctx } = await farm(A);
            await importCompanyRegister(file([company(B, 'ДВЕ')]));
            await submitFarmEik(ctx, { eik: B });
            expect((await claimOf(tenantId))?.registeredCompany?.name).toBe('ДВЕ ЕООД');
            await submitFarmEik(ctx, { eik: C });
            expect((await claimOf(tenantId))?.registeredCompany).toBeNull();
            expect(await lines(tenantId)).toBe(0);
            // The count can see this farm's lines at all.
            expect(await raw.auditLog.count({ where: { tenantId } })).toBeGreaterThan(0);
        });

        it('writes nothing when nothing changed', async () => {
            const next = file([company(A, 'ЕДНО')]);
            await importCompanyRegister(next);
            const { tenantId } = await farm(A);
            const version = () => raw.$queryRaw<{ x: string }[]>`
                SELECT xmin::text AS x FROM "FarmClaimRegisterEntry" WHERE "tenantId" = ${tenantId}`;
            const before = await version();
            expect(before).toHaveLength(1);
            await importCompanyRegister(next);
            expect(await version()).toEqual(before);
        });

        it('a claim confirmed while the lookup key changes keeps its name', async () => {
            const { LOOKUP_HMAC_KEY: key, LOOKUP_HMAC_KEY_PREVIOUS: previous } = process.env;
            const set = (name: string, value: string | undefined) => {
                if (value === undefined) delete process.env[name]; else process.env[name] = value;
            };
            try {
                set('LOOKUP_HMAC_KEY', 'made-up-lookup-key-before-0123456789abcdef'); // pragma: allowlist secret
                set('LOOKUP_HMAC_KEY_PREVIOUS', undefined);
                await importCompanyRegister(file([company(A, 'ЕДНО')]));
                const { tenantId } = await farm(A);
                const claim = await claimOf(tenantId);
                set('LOOKUP_HMAC_KEY_PREVIOUS', process.env.LOOKUP_HMAC_KEY);
                set('LOOKUP_HMAC_KEY', 'made-up-lookup-key-after-0123456789abcdef'); // pragma: allowlist secret
                const was = await raw.farmIdentityClaim.findUniqueOrThrow({ where: { id: claim!.id } });
                expect(await verifyFarmClaim({ claimId: claim!.id, reviewedBy: 'user:x', eik: A })).toEqual({ result: 'VERIFIED' });
                const now = await raw.farmIdentityClaim.findUniqueOrThrow({ where: { id: claim!.id } });
                expect(now.eikHash).not.toBe(was.eikHash);
                expect((await claimOf(tenantId))?.registeredCompany?.name).toBe('ЕДНО ЕООД');
            } finally {
                set('LOOKUP_HMAC_KEY', key);
                set('LOOKUP_HMAC_KEY_PREVIOUS', previous);
            }
        });

        it('a corrected number takes its own name, or none', async () => {
            await importCompanyRegister(file([company(A, 'ГРЕШНА'), company(B, 'ВЯРНА')]));
            const { tenantId, ctx } = await farm(A);
            await submitFarmEik(ctx, { eik: B });
            expect((await claimOf(tenantId))?.registeredCompany?.name).toBe('ВЯРНА ЕООД');
            await submitFarmEik(ctx, { eik: C });
            expect((await claimOf(tenantId))?.registeredCompany).toBeNull();
        });

        it('a claim made before the first import gets its name from it, and loses it with the company', async () => {
            const { tenantId } = await farm(D);
            expect((await claimOf(tenantId))?.registeredCompany).toBeNull();
            expect(await importCompanyRegister(file([company(D, 'ЧАКАЩА'), company(A, 'ЕДНО')]))).toMatchObject({ claims: 1 });
            expect((await claimOf(tenantId))?.registeredCompany?.name).toBe('ЧАКАЩА ЕООД');
            await importCompanyRegister(file([company(A, 'ЕДНО')]), { force: true });
            expect((await claimOf(tenantId))?.registeredCompany).toBeNull();
        });

        it('a disputed claim keeps up as well, since it can be reopened', async () => {
            await importCompanyRegister(file([company(D, 'СТАРО'), company(A, 'ЕДНО')]));
            const { tenantId } = await farm(D);
            const claim = await claimOf(tenantId);
            await raw.farmIdentityClaim.update({ where: { id: claim!.id }, data: { status: 'DISPUTED' } });
            await importCompanyRegister(file([company(A, 'ЕДНО')]), { force: true });
            await raw.farmIdentityClaim.update({ where: { id: claim!.id }, data: { status: 'PENDING' } });
            expect((await claimOf(tenantId))?.registeredCompany).toBeNull();
        });
    });
});
