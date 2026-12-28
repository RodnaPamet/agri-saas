/**
 * Replaces our copy of the register's company names with the ones in a file made
 * by `scripts/company-register-extract.ts` (OD21, #3862). The operator's side is
 * `docs/runbooks/company-register.md`.
 *
 * The file is read line by line into a temporary table and swapped in at the end
 * of the same transaction. So a file cut short, a line that may not be stored or
 * a lost connection leaves the old copy exactly as it was, and people go on
 * reading it meanwhile. Running the same file again changes nothing.
 */
import { createReadStream } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';

import prisma from '@/lib/prisma';
import { CompanyFileError, readHeader, readLine, type CompanyRecord } from '@/lib/company-register/format';
import { logger } from '@/lib/observability/logger';
import { hashForLookupCandidates } from '@/lib/security/encryption';

import { noteRegisteredCompanyOnClaim } from './company-register';

/**
 * Small on purpose: Prisma keeps the arguments of its last hundred queries for
 * its debug log, so a hundred batches are always in memory. At 5,000 rows each
 * that was half the register.
 */
const BATCH = 500;
/** Far longer than any real line; past it the file is not one of ours. */
const MAX_LINE = 10_000;
const TIMEOUT_MS = 30 * 60_000;

async function* linesOf(path: string): AsyncGenerator<string> {
    const file = createReadStream(path);
    const input = file.pipe(createGunzip());
    file.on('error', (err) => input.destroy(err));
    const utf8 = new StringDecoder('utf8');
    let rest = '';
    try {
        for await (const chunk of input) {
            const lines = (rest + utf8.write(chunk as Buffer)).split('\n');
            rest = lines.pop() ?? '';
            if (rest.length > MAX_LINE) throw new CompanyFileError('NOT_READABLE', 'a line is far too long');
            yield* lines;
        }
        if (rest) yield rest;
    } finally {
        file.destroy();
        input.destroy();
    }
}

export interface ImportReport {
    through: string;
    companies: number;
    removed: number;
    changed: number;
    /** Unconfirmed ЕИК claims whose registered name was looked up again. */
    claims: number;
}

/**
 * `force` accepts a file that is older than the copy, or that holds more than a
 * tenth fewer companies. Either is usually a folder with files missing.
 */
export async function importCompanyRegister(
    path: string,
    { force = false }: { force?: boolean } = {},
): Promise<ImportReport> {
    // Claims staff have not confirmed keep only a hash, so their numbers are
    // recognised while the file goes by. Disputed ones too: they can be reopened. A claim made before the first import gets its name
    // this way.
    const waiting = await prisma.farmIdentityClaim.findMany({
        where: { kind: 'EIK', status: { in: ['PENDING', 'DISPUTED'] } },
        select: { id: true, tenantId: true, eikHash: true },
        take: 10_000,
    });
    const tenantOf = new Map(waiting.map((c) => [c.eikHash, [] as string[]]));
    for (const c of waiting) tenantOf.get(c.eikHash)?.push(c.tenantId);
    const recognised: { tenantId: string; eik: string }[] = [];
    const recognisedHashes = new Set<string>();

    const report = await prisma.$transaction(async (tx) => {
        const [{ free }] = await tx.$queryRaw<{ free: boolean }[]>`
            SELECT pg_try_advisory_xact_lock(hashtext('company-register-import')) AS free`;
        if (!free) throw new CompanyFileError('ALREADY_RUNNING', 'another import is running');
        await tx.$executeRaw`
            CREATE TEMP TABLE "company_register_incoming" (
                "eik" TEXT PRIMARY KEY, "name" TEXT NOT NULL, "legalForm" TEXT NOT NULL,
                "status" TEXT, "asOf" DATE NOT NULL
            ) ON COMMIT DROP`;

        let through: string | null = null;
        let companies = 0;
        let promised: number | null = null;
        let at = 0;
        let batch: CompanyRecord[] = [];
        const store = async () => {
            if (batch.length === 0) return;
            await tx.$executeRaw`
                INSERT INTO "company_register_incoming"
                SELECT * FROM unnest(
                    ${batch.map((c) => c.eik)}::text[], ${batch.map((c) => c.name)}::text[],
                    ${batch.map((c) => c.legalForm)}::text[], ${batch.map((c) => c.status)}::text[],
                    ${batch.map((c) => c.asOf)}::date[]
                )`;
            batch = [];
        };
        for await (const line of linesOf(path)) {
            at += 1;
            if (through === null) {
                ({ through } = readHeader(line));
                continue;
            }
            if (promised !== null) throw new CompanyFileError('NOT_READABLE', `line ${at} is after the last line`);
            const company = readLine(line, at);
            if ('companies' in company) {
                promised = company.companies;
                continue;
            }
            companies += 1;
            batch.push(company);
            if (tenantOf.size > 0) {
                for (const hash of hashForLookupCandidates(company.eik, 'eik')) {
                    if (!tenantOf.has(hash)) continue;
                    recognisedHashes.add(hash);
                    for (const tenantId of tenantOf.get(hash) ?? []) recognised.push({ tenantId, eik: company.eik });
                }
            }
            if (batch.length === BATCH) await store();
        }
        await store();
        if (through === null) readHeader(undefined);
        if (promised !== companies || companies === 0) {
            throw new CompanyFileError('CUT_SHORT', `the file holds ${companies} companies and says ${promised ?? 'nothing'}`);
        }

        const [held] = await tx.$queryRaw<{ companies: number; latest: string | null }[]>`
            SELECT count(*)::int AS companies, max("asOf")::text AS latest FROM "RegisteredCompany"`;
        if (!force && held.latest !== null && held.latest > (through ?? '')) {
            throw new CompanyFileError('OLDER_FILE', `the file ends on ${through}, our copy on ${held.latest}`);
        }
        if (!force && companies < held.companies * 0.9) {
            throw new CompanyFileError('FAR_FEWER', `the file holds ${companies} companies, our copy ${held.companies}`);
        }

        await tx.$executeRaw`ANALYZE "company_register_incoming"`;
        const removed = await tx.$executeRaw`
            DELETE FROM "RegisteredCompany" c
             WHERE NOT EXISTS (SELECT 1 FROM "company_register_incoming" i WHERE i."eik" = c."eik")`;
        const changed = await tx.$executeRaw`
            INSERT INTO "RegisteredCompany" ("eik", "name", "legalForm", "status", "asOf")
            SELECT "eik", "name", "legalForm", "status", "asOf" FROM "company_register_incoming"
            ON CONFLICT ("eik") DO UPDATE
               SET "name" = EXCLUDED."name", "legalForm" = EXCLUDED."legalForm",
                   "status" = EXCLUDED."status", "asOf" = EXCLUDED."asOf"
             WHERE ("RegisteredCompany"."name", "RegisteredCompany"."legalForm", "RegisteredCompany"."status", "RegisteredCompany"."asOf")
                   IS DISTINCT FROM (EXCLUDED."name", EXCLUDED."legalForm", EXCLUDED."status", EXCLUDED."asOf")`;
        // A company this file no longer has must not go on being named to staff.
        await tx.farmClaimRegisterEntry.deleteMany({
            where: { claimId: { in: waiting.filter((c) => !recognisedHashes.has(c.eikHash)).map((c) => c.id) } },
        });
        return { through: through ?? '', companies, removed, changed };
    }, { timeout: TIMEOUT_MS, maxWait: 10_000 });

    for (const claim of recognised) await noteRegisteredCompanyOnClaim(claim);
    logger.info('company-register.imported', { component: 'company-register', ...report, claims: recognised.length });
    return { ...report, claims: recognised.length };
}

/** How much is held, and from when. */
export async function companyRegisterStatus(): Promise<{ companies: number; latest: string | null; bytes: number }> {
    const [row] = await prisma.$queryRaw<{ companies: number; latest: string | null; bytes: bigint }[]>`
        SELECT count(*)::int AS companies, max("asOf")::text AS latest,
               pg_total_relation_size('"RegisteredCompany"') AS bytes
          FROM "RegisteredCompany"`;
    return { ...row, bytes: Number(row.bytes) };
}
