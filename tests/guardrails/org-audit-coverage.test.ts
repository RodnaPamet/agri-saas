/**
 * Guardrail — Epic B: Org Audit Trail coverage.
 *
 * Enforces TWO governance invariants that protect the SOC 2 CC6.1
 * evidence path:
 *
 *   1. Every usecase file that MUTATES `OrgMembership`
 *      (`{prisma|tx|db}.orgMembership.{create|update|delete}`, or raw
 *      SQL that INSERTs, UPDATEs or DELETEs "OrgMembership") MUST
 *      also emit org audit via `appendOrgAuditEntry(...)` (or its
 *      file-local wrapper that fans into it). Without this, an org
 *      privilege change can land without a durable, immutable
 *      compliance record — exactly the gap Epic B closed.
 *
 *   2. Every value in the Prisma `OrgAuditAction` enum MUST appear at
 *      least once in `src/app-layer/usecases/` (i.e. is actually
 *      emitted somewhere). Catches the case where a future PR adds an
 *      enum value without wiring the emission.
 *
 * Detection is a static source scan rather than runtime analysis so
 * the guardrail catches silent mutation paths even if they're never
 * exercised by the current test suite.
 *
 * The mutation regression proof at the bottom of this file confirms
 * the detector is real (not a vacuous pass) by mutating the source
 * string in-memory and re-running the detector against the broken
 * variant.
 */

import * as fs from 'fs';
import * as path from 'path';

import { REGISTRY_BY_MODEL } from '@/lib/privacy/personal-data-registry';

import { collectSourceFiles } from '../helpers/collect-files';

const REPO_ROOT = path.resolve(__dirname, '../..');
const USECASES_DIR = path.join(REPO_ROOT, 'src/app-layer/usecases');
const ENUMS_FILE = path.join(REPO_ROOT, 'prisma/schema/enums.prisma');

// ─── 1) Discovery — usecases that mutate OrgMembership ─────────────

/**
 * A write to one model, through the ORM or in raw SQL (#3822). The table is
 * quoted, as Postgres requires for a mixed-case name; the quote may be escaped
 * and the schema named. Case-insensitive for the SQL keywords, which also lets
 * `OrgInvite` match the `orgInvite` delegate.
 */
const mutationOf = (model: string): RegExp =>
    new RegExp(
        String.raw`\b(?:prisma|tx|db)\.${model}\.(?:create|update|delete|upsert|createMany|updateMany|deleteMany)\b` +
        String.raw`|\b(?:INSERT\s+INTO|UPDATE|DELETE\s+FROM)\s+(?:ONLY\s+)?(?:\\?"?public\\?"?\.)?\\?"${model}\\?"`,
        'i',
    );

const ORG_MEMBERSHIP_MUTATION_RE = mutationOf('OrgMembership');

// Epic D — invitation lifecycle mutations also need audit coverage.
const ORG_INVITE_MUTATION_RE = mutationOf('OrgInvite');

const APPEND_ORG_AUDIT_RE = /\bappendOrgAuditEntry\s*\(/;

/**
 * Files that mutate OrgMembership but legitimately don't need to
 * emit org audit (e.g. read-only helpers, schema-management
 * scripts). Must include a `reason`.
 */
const EXEMPT_FILES: ReadonlyArray<{ file: string; reason: string }> = [
    {
        file: 'src/app-layer/usecases/account-erasure.ts',
        reason:
            'Deletes the invitations addressed to a person whose account is being erased. ' +
            'No privilege is granted or removed (an unredeemed invite gives none), and an ' +
            'org audit row about it would record the very address the erasure removes. ' +
            'NOT covered by that reason: the same file also ends the person\'s OrgMembership ' +
            'rows, through its registry loop. This scan cannot see that write (the delegate is ' +
            'looked up by name); it IS audited (#3924), which ' +
            'tests/integration/erasure-seats-and-assignees.test.ts executes.',
    },
];

/**
 * Measured 2026-10-30. A hand-rolled walk here can be gutted to `return []`
 * and every assertion built on it still passes, because they all look for a
 * MISSING entry — so an empty population reports full coverage having read
 * nothing. #865 measured that shape at 81% of the guards a sweep could audit.
 * `collectSourceFiles` refuses an empty result, which makes the guarantee
 * structural rather than inferred from a mutation (#2377).
 */
const USECASE_TS_FLOOR = 100;

function listTsFiles(dir: string): string[] {
    return collectSourceFiles({
        roots: [dir],
        extensions: ['.ts'],
        exclude: (rel) => rel.endsWith('.d.ts'),
        floor: USECASE_TS_FLOOR,
    });
}

function findOrgMembershipMutators(): { file: string; relPath: string; src: string }[] {
    const files = listTsFiles(USECASES_DIR);
    const hits: { file: string; relPath: string; src: string }[] = [];
    for (const abs of files) {
        const src = fs.readFileSync(abs, 'utf8');
        if (ORG_MEMBERSHIP_MUTATION_RE.test(src)) {
            hits.push({
                file: abs,
                relPath: path.relative(REPO_ROOT, abs),
                src,
            });
        }
    }
    return hits;
}

function findOrgInviteMutators(): { file: string; relPath: string; src: string }[] {
    const files = listTsFiles(USECASES_DIR);
    const hits: { file: string; relPath: string; src: string }[] = [];
    for (const abs of files) {
        const src = fs.readFileSync(abs, 'utf8');
        if (ORG_INVITE_MUTATION_RE.test(src)) {
            hits.push({
                file: abs,
                relPath: path.relative(REPO_ROOT, abs),
                src,
            });
        }
    }
    return hits;
}

/**
 * Is this file exempt from the org-audit requirement?
 *
 * The list is a parameter with a default rather than a closed-over const, so
 * the behaviour can be exercised whatever EXEMPT_FILES holds. With an empty list,
 * `isExempt` returns false for every input, `return false` reproduces it
 * exactly, and there is no assertion that can tell the real implementation
 * from a gutted one — which is what `selector-teeth` reported (#971).
 *
 * Callers pass one argument; only the control below passes two.
 */
function isExempt(
    relPath: string,
    list: ReadonlyArray<{ file: string; reason: string }> = EXEMPT_FILES,
): boolean {
    return list.some((e) => e.file === relPath);
}

// ─── 2) Discovery — OrgAuditAction enum values ─────────────────────

function readOrgAuditActionValues(): string[] {
    const text = fs.readFileSync(ENUMS_FILE, 'utf8');
    const enumBlock = text.match(/enum\s+OrgAuditAction\s*\{([^}]+)\}/);
    if (!enumBlock) {
        throw new Error(
            `OrgAuditAction enum not found in ${path.relative(REPO_ROOT, ENUMS_FILE)}. ` +
            `Did the schema file move?`,
        );
    }
    return enumBlock[1]
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith('//') && !l.startsWith('/*'))
        // Strip trailing comments / commas
        .map((l) => l.replace(/[,/].*$/, '').trim())
        .filter((l) => /^[A-Z_]+$/.test(l));
}

function readAllUsecaseSources(): string {
    return listTsFiles(USECASES_DIR)
        .map((f) => fs.readFileSync(f, 'utf8'))
        .join('\n');
}

// ─── Tests ────────────────────────────────────────────────────────

describe('Epic B — org audit coverage guardrail', () => {
    it('control: the exemption mechanism selects, and the list is the known one', () => {
        // Pinned exactly: an exemption is a decision about compliance
        // evidence, so adding one has to change this line too.
        expect(EXEMPT_FILES.map((e) => e.file)).toEqual([
            'src/app-layer/usecases/account-erasure.ts',
        ]);
        // It covers invitations only: an exempt file that wrote memberships
        // where the scan can see it would be hiding a privilege change.
        for (const { file } of EXEMPT_FILES) {
            const src = fs.readFileSync(path.join(REPO_ROOT, file), 'utf8');
            expect(ORG_INVITE_MUTATION_RE.test(src)).toBe(true);
            expect(ORG_MEMBERSHIP_MUTATION_RE.test(src)).toBe(false);
        }
        // Where it can't: account erasure ends memberships through a delegate
        // looked up by name. While the registry says so, the exemption does too.
        expect(REGISTRY_BY_MODEL.get('OrgMembership')?.action).toBe('DELETE_ROW');
        expect(EXEMPT_FILES[0]!.reason).toContain('OrgMembership');
        expect(isExempt('src/anything/at/all.ts')).toBe(false);

        // And the MECHANISM, exercised through `isExempt` itself against a
        // probe list. This is the assertion that has teeth: a collapsed
        // `isExempt` fails the first line, where asserting only against the
        // real list alone could not tell it from the original.
        const probe = [{ file: 'src/probe/only.ts', reason: 'control' }];
        expect(isExempt('src/probe/only.ts', probe)).toBe(true);
        expect(isExempt('src/probe/other.ts', probe)).toBe(false);
    });

    it('control: a raw-SQL write is selected, a raw-SQL read is not (#3822)', () => {
        const writes = (table: string) => [
            `await tx.$executeRaw\`DELETE FROM "${table}" WHERE "id" = \${id}\`;`,
            `tx.$executeRaw\`\n    delete from\n        "${table}"\``,
            `tx.$executeRaw\`UPDATE "${table}" SET "role" = 'ORG_ADMIN'\``,
            `tx.$executeRaw\`INSERT INTO "public"."${table}" ("id") VALUES (1)\``,
            `prisma.$executeRawUnsafe("DELETE FROM \\"${table}\\"")`,
        ];
        for (const src of writes('OrgInvite')) {
            expect([src, ORG_INVITE_MUTATION_RE.test(src)]).toEqual([src, true]);
            expect([src, ORG_MEMBERSHIP_MUTATION_RE.test(src)]).toEqual([src, false]);
        }
        for (const src of writes('OrgMembership')) {
            expect([src, ORG_MEMBERSHIP_MUTATION_RE.test(src)]).toEqual([src, true]);
        }

        const reads = [
            `SELECT count(*) FROM "OrgMembership" m WHERE m."userId" = $1`,
            `SELECT 1 FROM "OrgInvite" FOR UPDATE`,
            `DELETE FROM "TenantInvite" WHERE lower("email") = lower($1)`,
        ];
        for (const src of reads) {
            expect([src, ORG_MEMBERSHIP_MUTATION_RE.test(src) || ORG_INVITE_MUTATION_RE.test(src)]).toEqual([src, false]);
        }

        // And the real one: account erasure deletes invitations in raw SQL.
        expect(findOrgInviteMutators().map((h) => h.relPath)).toContain(
            'src/app-layer/usecases/account-erasure.ts',
        );
    });

    it('discovers at least one OrgMembership-mutating usecase (sanity)', () => {
        // If this fires zero, either OrgMembership has been removed
        // entirely or the regex has rotted — either way we want to
        // know loudly.
        const hits = findOrgMembershipMutators();
        expect(hits.length).toBeGreaterThan(0);
    });

    test.each(
        findOrgMembershipMutators()
            .filter((h) => !isExempt(h.relPath))
            .map((h) => [h.relPath, h] as const),
    )(
        '%s emits appendOrgAuditEntry alongside its OrgMembership mutation',
        (relPath, hit) => {
            if (!APPEND_ORG_AUDIT_RE.test(hit.src)) {
                const exemptHint =
                    '\n\n  (Every OrgMembership mutation is a privilege-affecting ' +
                    'change that must leave durable audit evidence under SOC 2 CC6.1.)';
                throw new Error(
                    [
                        `Org audit coverage gap.`,
                        ``,
                        `  File:    ${relPath}`,
                        `  Pattern: ${ORG_MEMBERSHIP_MUTATION_RE.source}`,
                        `  Missing: ${APPEND_ORG_AUDIT_RE.source}`,
                        ``,
                        `Why:`,
                        `  This file mutates OrgMembership rows but never calls`,
                        `  appendOrgAuditEntry. Org privilege changes that don't`,
                        `  hit the OrgAuditLog ledger leave no immutable evidence`,
                        `  for compliance review (SOC 2 CC6.1).`,
                        ``,
                        `Fix:`,
                        `  1. Import: import { appendOrgAuditEntry } from '@/lib/audit/org-audit-writer';`,
                        `  2. After the mutation commits, emit a row matching the`,
                        `     OrgAuditAction value of the operation (ORG_MEMBER_ADDED,`,
                        `     ORG_MEMBER_REMOVED, ORG_MEMBER_ROLE_CHANGED, …).`,
                        `  3. If this mutation is genuinely not a privilege change`,
                        `     (rare — most OrgMembership writes are), add an entry to`,
                        `     EXEMPT_FILES at the top of this guardrail with a`,
                        `     written reason.`,
                        exemptHint,
                    ].join('\n'),
                );
            }
        },
    );

    test.each(
        findOrgInviteMutators()
            .filter((h) => !isExempt(h.relPath))
            .map((h) => [h.relPath, h] as const),
    )(
        '%s emits appendOrgAuditEntry alongside its OrgInvite mutation',
        (relPath, hit) => {
            if (!APPEND_ORG_AUDIT_RE.test(hit.src)) {
                throw new Error(
                    [
                        `Org invite audit coverage gap.`,
                        ``,
                        `  File:    ${relPath}`,
                        `  Pattern: ${ORG_INVITE_MUTATION_RE.source}`,
                        `  Missing: ${APPEND_ORG_AUDIT_RE.source}`,
                        ``,
                        `Why:`,
                        `  This file mutates OrgInvite rows but never calls`,
                        `  appendOrgAuditEntry. Invitation lifecycle events`,
                        `  (created / redeemed / revoked) must leave durable`,
                        `  evidence — Epic D builds on this for compliance review.`,
                        ``,
                        `Fix:`,
                        `  1. Import: import { appendOrgAuditEntry } from '@/lib/audit/org-audit-writer';`,
                        `  2. Emit ORG_INVITE_CREATED / ORG_INVITE_REDEEMED /`,
                        `     ORG_INVITE_REVOKED / ORG_INVITE_REFUSED matching the`,
                        `     operation. A REFUSED redemption is not a flavour of`,
                        `     REDEEMED: the invite was burnt and nobody was let in`,
                        `     (#3490).`,
                    ].join('\n'),
                );
            }
        },
    );

    it('every OrgAuditAction enum value is emitted by at least one usecase', () => {
        const values = readOrgAuditActionValues();
        expect(values.length).toBeGreaterThan(0);
        const allUsecaseSrc = readAllUsecaseSources();

        const dangling = values.filter((v) => !allUsecaseSrc.includes(v));
        if (dangling.length > 0) {
            throw new Error(
                [
                    `OrgAuditAction enum values that are never emitted:`,
                    ...dangling.map((v) => `  - ${v}`),
                    ``,
                    `Why:`,
                    `  An enum value with no emission site is dead taxonomy.`,
                    `  Either wire emission for the new value, or remove it`,
                    `  from prisma/schema/enums.prisma in the same PR.`,
                ].join('\n'),
            );
        }
    });

    // ─── Mutation regression proof ────────────────────────────────
    //
    // Confirms the detector actually catches missing emissions. We
    // mutate the source of `org-members.ts` in-memory by stripping
    // every `appendOrgAuditEntry(` call site, then re-run the
    // detector logic. If the detector still passes on the broken
    // variant, the guardrail itself is broken and this regression
    // test fails loud.

    it('mutation regression — stripping appendOrgAuditEntry trips the guard', () => {
        const hits = findOrgMembershipMutators();
        const orgMembers = hits.find((h) =>
            h.relPath.endsWith('usecases/org-members.ts'),
        );
        expect(orgMembers).toBeDefined();
        if (!orgMembers) return;

        // Strip every appendOrgAuditEntry( call by replacing it with
        // a sentinel that the detector won't match. We don't write
        // back to disk — the mutation is in-memory only.
        const broken = orgMembers.src.replace(
            /\bappendOrgAuditEntry\s*\(/g,
            '/* removed-for-test */ noopFn(',
        );

        // Detector says "still has audit"? Then the guardrail is
        // vacuous — the regex isn't really checking anything.
        expect(ORG_MEMBERSHIP_MUTATION_RE.test(broken)).toBe(true);
        expect(APPEND_ORG_AUDIT_RE.test(broken)).toBe(false);
    });
});
