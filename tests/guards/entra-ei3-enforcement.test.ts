/**
 * EI-3 ratchet — Entra group → role enforcement must stay wired at sign-in:
 * the sync module exists, OWNER stays immune, the gate consumes
 * `enforceGroupGate`, membership is only UPDATED (never created), and the jwt
 * callback delegates to it.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

const ROOT = path.resolve(__dirname, '../..');
const read = (p: string) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const exists = (p: string) => fs.existsSync(path.join(ROOT, p));

describe('EI-3 Entra group → role enforcement', () => {
    const sync = () => read('src/lib/auth/entra-group-sync.ts');

    it('the sync module exposes the one-farm sync and the sign-in entry point', () => {
        expect(exists('src/lib/auth/entra-group-sync.ts')).toBe(true);
        expect(sync()).toMatch(/export async function syncEntraMembershipRole/);
        expect(sync()).toMatch(/export async function syncEntraMembershipsAtSignIn/);
    });

    it('OWNER is immune to sync + gate', () => {
        expect(sync()).toMatch(/owner_immune/);
        expect(sync()).toMatch(/=== 'OWNER'/);
    });

    it('the gate consumes enforceGroupGate', () => {
        expect(sync()).toMatch(/enforceGroupGate/);
        expect(sync()).toMatch(/gateDenied/);
    });

    it('membership is only UPDATED, never created (no-auto-join stays intact)', () => {
        const src = sync();
        expect(src).toMatch(/tenantMembership\.update/);
        expect(src).not.toMatch(/tenantMembership\.(create|upsert|createMany)/);
    });

    it('the role change is audited as MEMBER_ROLE_CHANGED via the entra_group_sync source', () => {
        expect(sync()).toMatch(/MEMBER_ROLE_CHANGED/);
        expect(sync()).toMatch(/entra_group_sync/);
    });

    it('the jwt callback delegates to the sync module', () => {
        const auth = read('src/auth.ts');
        const sync = auth.indexOf('await syncEntraMembershipsAtSignIn(');
        const claims = auth.indexOf('await applyMembershipClaims(token, user.id)');
        // Before the claims, or the token names a farm that just refused them.
        expect(sync).toBeGreaterThan(0);
        expect(claims).toBeGreaterThan(sync);
    });

    it('every reader of the verdict asks the one helper', () => {
        for (const f of ['src/auth.ts', 'src/lib/tenant-context.ts', 'src/lib/auth/api-key-auth.ts']) {
            expect(read(f)).toMatch(/await farmsHeldByEntraGate\(/);
        }
    });

    describe('every read of an organization’s farms is resolved for the reader', () => {
        // Provisioning lists the farms to WRITE memberships into, for somebody
        // other than the caller, so there is no reader to hold out.
        // `org-tenants` looks up the one farm being removed, by its id.
        const NOT_A_READ = new Set([
            'src/app-layer/usecases/org-provisioning.ts',
            'src/app-layer/usecases/org-tenants.ts',
        ]);

        /** The arguments of each query in `code` that reaches an organization's farms. */
        const orgFarmReads = (code: string): string[] => {
            const out: string[] = [];
            for (const m of code.matchAll(/\b(\w+)\.(?:find\w+|count|groupBy|aggregate)\(/g)) {
                let depth = 0;
                let end = m.index + m[0].length - 1;
                for (; end < code.length; end++) {
                    if (code[end] === '(') depth++;
                    else if (code[end] === ')' && --depth === 0) break;
                }
                const args = code.slice(m.index + m[0].length, end);
                const byOrg = m[1] === 'tenant' && /\borganizationId\b/.test(args);
                const included = /^org/.test(m[1]) && /\btenants:/.test(args);
                if (byOrg || included) out.push(args);
            }
            return out;
        };
        const resolved = (args: string) => /\bgateVerdictOf\(/.test(args);

        it('across src/', () => {
            const reads = collectSourceFiles({ roots: ['src'], skipDirs: ['node_modules', 'generated'] }).flatMap((f) => {
                const file = path.relative(ROOT, path.resolve(ROOT, f)).split(path.sep).join('/');
                const code = blankNonCode(read(file));
                return orgFarmReads(code).map((args) => ({
                    file,
                    ok: resolved(args) && /\bwithoutHeldFarms\(/.test(code),
                }));
            });
            console.log(`[org-farm-reads] ${reads.length} queries reach an organization's farms`);
            // Positive control: the known readers and the exempt writer.
            expect(reads.map((r) => r.file)).toEqual(expect.arrayContaining([
                'src/app-layer/repositories/PortfolioRepository.ts',
                'src/app/api/org/[orgSlug]/route.ts',
                'src/app/api/org/[orgSlug]/tenants/route.ts',
                ...NOT_A_READ,
            ]));
            expect(reads.filter((r) => !r.ok && !NOT_A_READ.has(r.file)).map((r) => r.file)).toEqual([]);
        });

        it.each([
            ['where first', 'db.tenant.findMany({ where: { organizationId }, select: { id: true } })'],
            ['select first', 'db.tenant.findMany({ select: { id: true }, where: { AND: [{ organizationId: o }] } })'],
            ['a count', 'prisma.tenant.count({ where: { organizationId: o } })'],
            ['through the organization', 'prisma.organization.findUnique({ where: { id }, include: { tenants: true } })'],
            ['through an org membership', 'prisma.orgMembership.findMany({ select: { organization: { select: { tenants: { select: { id: true } } } } } })'],
        ])('sees %s', (_name, code) => {
            expect(orgFarmReads(code).map(resolved)).toEqual([false]);
        });

        it('judges each query on its own, and ignores a read of one farm', () => {
            const good = 'db.tenant.findMany({ where: { organizationId: o }, select: { memberships: gateVerdictOf(u) } });';
            expect(orgFarmReads(`${good} db.tenant.count({ where: { organizationId: o } })`).map(resolved)).toEqual([true, false]);
            expect(orgFarmReads('db.tenant.findUnique({ where: { id } })')).toEqual([]);
        });
    });

    it('the role-sync metric recorder exists', () => {
        expect(read('src/lib/observability/metrics.ts')).toMatch(/export function recordEntraRoleSync/);
    });
});
