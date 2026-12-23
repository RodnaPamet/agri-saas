/**
 * Every organization read that walks farms leaves out a farm whose Entra group
 * gate holds the reader out, as the farm's own pages do.
 *
 * Five farms in one organization, read by two people, so each exclusion is
 * observed beside an inclusion: HELD is held for Ana alone, UNGATED carries the
 * same stamp with the gate switched off, OWNED carries it on an OWNER (never
 * held), JOINED has no stamp, and STRANGE has no membership of Ana's at all.
 */
import { randomUUID } from 'node:crypto';

import { NextRequest } from 'next/server';

import { DB_AVAILABLE } from './db-helper';

const getOrgCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({
    ...jest.requireActual<Record<string, unknown>>('@/app-layer/context'),
    getOrgCtx: (...a: unknown[]) => getOrgCtx(...a),
}));

import { GET as orgGET } from '@/app/api/org/[orgSlug]/route';
import { GET as tenantsGET } from '@/app/api/org/[orgSlug]/tenants/route';
import { GET as exportGET } from '@/app/api/org/[orgSlug]/portfolio/export/route';
import type { OrgContext } from '@/app-layer/types';
import { PortfolioRepository } from '@/app-layer/repositories/PortfolioRepository';
import {
    getOverdueEvidenceAcrossOrg,
    getPortfolioOverview,
    getPortfolioSummary,
    getPortfolioTenantHealth,
    getPortfolioTrends,
    listOverdueEvidenceAcrossOrg,
} from '@/app-layer/usecases/portfolio';
import { getPortfolioGrainSummary } from '@/app-layer/usecases/portfolio-grain';
import { prisma } from '@/lib/prisma';

const describeFn = DB_AVAILABLE ? describe : describe.skip;

const run = randomUUID().slice(0, 8);
const FARMS = ['held', 'joined', 'owned', 'strange', 'ungated'] as const;
type Farm = (typeof FARMS)[number];
const id: Partial<Record<Farm, string>> = {};
let orgId = '';
let ana = '';
let boris = '';

const ctx = (userId: string): OrgContext => ({
    requestId: `req-${run}`,
    userId,
    organizationId: orgId,
    orgSlug: `ohf-${run}`,
    orgRole: 'ORG_ADMIN',
    permissions: {
        canViewPortfolio: true,
        canDrillDown: true,
        canExportReports: true,
        canManageTenants: true,
        canManageMembers: true,
        canConfigureDashboard: true,
    },
});

const named = (names: Iterable<string>) => [...new Set(names)].map((n) => n.split(' ')[0]).sort();
const farmsIn = (text: string) => FARMS.filter((f) => text.includes(`${f} ${run}`));
const request = (path: string) => new NextRequest(`http://localhost${path}`);
const params = { params: Promise.resolve({ orgSlug: `ohf-${run}` }) };

/** Each read, as the farms it reported. */
const READS: Record<string, (userId: string) => Promise<string[]>> = {
    'the shared farm list': async (u) =>
        named((await PortfolioRepository.getOrgTenantIds(orgId, u)).map((t) => t.name)),
    'tenant health': async (u) => named((await getPortfolioTenantHealth(ctx(u))).map((r) => r.name)),
    'overview health': async (u) =>
        named((await getPortfolioOverview(ctx(u))).tenantHealth.map((r) => r.name)),
    'overdue evidence preview': async (u) =>
        named((await getOverdueEvidenceAcrossOrg(ctx(u))).map((r) => r.tenantName)),
    'overdue evidence page': async (u) =>
        named((await listOverdueEvidenceAcrossOrg(ctx(u), { limit: 50 })).rows.map((r) => r.tenantName)),
    grain: async (u) =>
        named((await getPortfolioGrainSummary(ctx(u))).perTenant.map((r) => r.tenantName)),
    'GET /tenants': async (u) => {
        getOrgCtx.mockResolvedValue(ctx(u));
        const res = await tenantsGET(request(`/api/org/ohf-${run}/tenants`), params);
        const body = (await res.json()) as { tenants: Record<string, unknown>[] };
        // The verdict decides the list and is not part of the answer.
        expect(Object.keys(body.tenants[0]).sort()).toEqual(['createdAt', 'id', 'industry', 'name', 'slug']);
        return named(body.tenants.map((t) => String(t.name)));
    },
    'the CSV export': async (u) => {
        getOrgCtx.mockResolvedValue(ctx(u));
        return farmsIn(await (await exportGET(request(`/api/org/ohf-${run}/portfolio/export`), params)).text());
    },
};

/** Drill-downs need a membership, so a farm the reader never joined is absent there. */
const NEEDS_MEMBERSHIP = new Set(['overdue evidence preview']);

const gate = (enforceGroupGate: boolean) => ({
    aadTenantId: randomUUID(),
    clientId: randomUUID(),
    groupClaimMode: 'securityGroup',
    enforceGroupGate,
    allowedDomains: [],
});

describeFn('organization reads and a farm that holds the reader out', () => {
    beforeAll(async () => {
        orgId = (await prisma.organization.create({ data: { name: `Org ${run}`, slug: `ohf-${run}` } })).id;
        const user = async (n: string) =>
            (await prisma.user.create({ data: { email: `ohf-${n}-${run}@example.test` }, select: { id: true } })).id;
        ana = await user('ana');
        boris = await user('boris');

        for (const farm of FARMS) {
            const tenant = await prisma.tenant.create({
                data: { name: `${farm} ${run}`, slug: `ohf-${farm}-${run}`, organizationId: orgId },
                select: { id: true },
            });
            id[farm] = tenant.id;
            const stamped = farm === 'held' || farm === 'ungated' || farm === 'owned';
            if (farm !== 'strange') {
                await prisma.tenantMembership.create({
                    data: {
                        tenantId: tenant.id,
                        userId: ana,
                        role: farm === 'owned' ? 'OWNER' : 'AUDITOR',
                        entraGateDeniedAt: stamped ? new Date() : null,
                    },
                });
            }
            await prisma.tenantMembership.create({
                data: { tenantId: tenant.id, userId: boris, role: 'AUDITOR' },
            });
            if (stamped) {
                await prisma.tenantIdentityProvider.create({
                    data: {
                        tenantId: tenant.id,
                        type: 'ENTRA_ID',
                        name: 'Entra',
                        isEnabled: true,
                        configJson: gate(farm !== 'ungated'),
                    },
                });
                await prisma.tenantEntraGroupMapping.create({
                    data: { tenantId: tenant.id, aadGroupId: randomUUID(), role: 'READER' },
                });
            }
            await prisma.evidence.create({
                data: {
                    tenantId: tenant.id,
                    title: `Synthetic ${farm}`,
                    type: 'TEXT',
                    nextReviewDate: new Date(Date.now() - 10 * 86_400_000),
                    status: 'SUBMITTED',
                },
            });
        }
    }, 60_000);

    it.each(Object.keys(READS))('%s', async (name) => {
        const expected = FARMS.filter((f) => f !== 'held' && !(f === 'strange' && NEEDS_MEMBERSHIP.has(name)));
        expect(await READS[name](ana)).toEqual(expected);
        // Control: the same read by somebody the farm does not hold out.
        expect(await READS[name](boris)).toEqual([...FARMS]);
    });

    it('the totals count the same farms as the lists', async () => {
        expect((await getPortfolioSummary(ctx(ana))).tenants.total).toBe(FARMS.length - 1);
        expect((await getPortfolioSummary(ctx(boris))).tenants.total).toBe(FARMS.length);

        const count = async (userId: string) => {
            getOrgCtx.mockResolvedValue(ctx(userId));
            const res = await orgGET(request(`/api/org/ohf-${run}`), params);
            return ((await res.json()) as { counts: { tenants: number } }).counts.tenants;
        };
        expect(await count(ana)).toBe(FARMS.length - 1);
        expect(await count(boris)).toBe(FARMS.length);
        // A removed farm leaves the count as it leaves the list.
        await prisma.tenant.update({ where: { id: id.joined }, data: { deletedAt: new Date() } });
        try {
            expect(await count(boris)).toBe((await READS['GET /tenants'](boris)).length);
            expect(await count(boris)).toBe(FARMS.length - 1);
        } finally {
            await prisma.tenant.update({ where: { id: id.joined }, data: { deletedAt: null } });
        }

        const trends = jest.spyOn(PortfolioRepository, 'getSnapshotTrends');
        try {
            await getPortfolioTrends(ctx(ana), 30);
            await getPortfolioTrends(ctx(boris), 30);
            expect(trends.mock.calls.map(([ids]) => ids.includes(id.held!))).toEqual([false, true]);
        } finally {
            trends.mockRestore();
        }
    });

    it('the farm is back as soon as it switches the gate off', async () => {
        const set = (on: boolean) =>
            prisma.tenantIdentityProvider.updateMany({
                where: { tenantId: id.held },
                data: { configJson: gate(on) },
            });
        await set(false);
        try {
            expect(await READS['the shared farm list'](ana)).toEqual([...FARMS]);
        } finally {
            await set(true);
        }
        expect(await READS['the shared farm list'](ana)).not.toContain('held');
    });
});
