/**
 * The inbound integration webhook, end to end against a real database.
 *
 * The sender has no session, so the signature is the only thing between the
 * internet and `IntegrationWebhookEvent`. The unit suites mock Prisma and the
 * crypto; these run the route, the usecase and the GitHub provider as they are,
 * and count rows.
 */
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

import { DB_AVAILABLE } from './db-helper';
import { prismaTestClient } from '../helpers/db';
import { registry } from '@/app-layer/integrations/registry';
import { GitHubProvider } from '@/app-layer/integrations/providers/github';
import { encryptField } from '@/lib/security/encryption';
import { purgeIntegrationWebhookEvents } from '@/app-layer/jobs/data-lifecycle';
import { clearAllRateLimits, INTEGRATION_WEBHOOK_LIMIT } from '@/lib/security/rate-limit';
import { WEBHOOK_MAX_BODY_BYTES } from '@/lib/http/capped-body';
import { POST } from '@/app/api/integrations/webhooks/[provider]/route';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const prisma = prismaTestClient();
const run = randomUUID().slice(0, 8);
const SECRET = `test-signing-value-${run}`;
const withoutSecret = `whauth-a-${run}`;
const signer = `whauth-b-${run}`;

function deliver(body: string, headers: Record<string, string> = {}, ip = `203.0.113.${1 + Math.floor(Math.random() * 250)}`) {
    return POST(
        new NextRequest('http://localhost/api/integrations/webhooks/github', {
            method: 'POST',
            body,
            headers: { 'content-type': 'application/json', 'x-forwarded-for': ip, ...headers },
        }),
        { params: Promise.resolve({ provider: 'github' }) },
    );
}
const sign = (body: string) => ({
    'x-hub-signature-256': `sha256=${createHmac('sha256', SECRET).update(body).digest('hex')}`,
});
/** Pretty-printed on purpose: only the raw bytes verify, not a re-serialisation. */
const payload = () => JSON.stringify({ action: 'edited', nonce: randomUUID() }, null, 2);
const rows = () => prisma.integrationWebhookEvent.findMany({
    where: { payloadJson: { path: ['action'], equals: 'edited' }, OR: [{ tenantId: { in: [withoutSecret, signer] } }, { tenantId: null }] },
});

describeFn('inbound integration webhooks', () => {
    beforeAll(async () => {
        // Nothing in the application registers the legacy provider today, so
        // the suite does it: the property has to hold on the day something does.
        if (!registry.getProvider('github')) registry.register(new GitHubProvider());
        for (const id of [withoutSecret, signer]) {
            await prisma.tenant.create({ data: { id, name: id, slug: id } });
        }
        await prisma.integrationConnection.create({
            data: {
                tenantId: withoutSecret, provider: 'github', name: 'no webhook secret',
                isEnabled: true, secretEncrypted: encryptField(JSON.stringify({ token: 'x' })),
                createdAt: new Date(Date.now() - 86_400_000),
            },
        });
        await prisma.integrationConnection.create({
            data: {
                tenantId: signer, provider: 'github', name: 'signed',
                isEnabled: true, secretEncrypted: encryptField(JSON.stringify({ webhookSecret: SECRET })),
            },
        });
    });
    beforeEach(async () => {
        clearAllRateLimits();
        await prisma.integrationWebhookEvent.deleteMany({ where: { tenantId: { in: [withoutSecret, signer] } } });
    });
    const savedFlag = process.env.RATE_LIMIT_ENABLED;
    afterEach(() => {
        if (savedFlag === undefined) delete process.env.RATE_LIMIT_ENABLED;
        else process.env.RATE_LIMIT_ENABLED = savedFlag;
    });
    afterAll(async () => {
        const where = { tenantId: { in: [withoutSecret, signer] } };
        await prisma.integrationWebhookEvent.deleteMany({ where });
        await prisma.integrationConnection.deleteMany({ where });
        await prisma.tenant.deleteMany({ where: { id: { in: [withoutSecret, signer] } } });
        await prisma.$disconnect();
    });

    it('stores a correctly signed delivery once, under the farm whose secret signed it', async () => {
        const body = payload();
        expect((await deliver(body, sign(body))).status).toBe(200);
        // A replay is acknowledged and not stored again.
        expect((await deliver(body, sign(body))).status).toBe(200);
        const stored = await rows();
        expect(stored.filter((r: { id: string; tenantId: string | null }) => r.tenantId === signer)).toHaveLength(1);
        expect(stored.filter((r: { id: string; tenantId: string | null }) => r.tenantId === withoutSecret)).toHaveLength(0);
    });

    it('stores nothing for a delivery that does not verify', async () => {
        const before = await prisma.integrationWebhookEvent.count();
        const body = payload();
        expect((await deliver(body)).status).toBe(401);
        expect((await deliver(body, { 'x-hub-signature-256': 'sha256=00' })).status).toBe(401);
        expect((await deliver(body, sign(`${body} `))).status).toBe(401);
        expect(await prisma.integrationWebhookEvent.count()).toBe(before);
    });

    it('refuses an oversized body before trying to verify it', async () => {
        const body = 'x'.repeat(WEBHOOK_MAX_BODY_BYTES + 1);
        expect((await deliver(body, sign(body))).status).toBe(413);
    });

    it('gives one address a budget, and leaves the next address its own', async () => {
        // Off by default under jest.
        process.env.RATE_LIMIT_ENABLED = '1';
        const ip = '198.51.100.9';
        for (let i = 0; i < INTEGRATION_WEBHOOK_LIMIT.maxAttempts; i++) {
            expect((await deliver('{}', {}, ip)).status).toBe(401);
        }
        const over = await deliver('{}', {}, ip);
        expect(over.status).toBe(429);
        expect(over.headers.get('retry-after')).toBeTruthy();
        expect((await deliver('{}', {}, '198.51.100.10')).status).toBe(401);
    });

    it('deletes receipts past 30 days and keeps younger ones', async () => {
        const at = (days: number) => new Date(Date.now() - days * 86_400_000);
        const make = (days: number) => prisma.integrationWebhookEvent.create({
            data: { tenantId: signer, provider: 'github', payloadJson: {}, headersJson: {}, status: 'processed', createdAt: at(days) },
        });
        const [old, young] = [await make(31), await make(29)];

        const dry = await purgeIntegrationWebhookEvents({ tenantId: signer, dryRun: true });
        expect(dry).toMatchObject({ scanned: 1, purged: 0 });
        const done = await purgeIntegrationWebhookEvents({ tenantId: signer });
        expect(done.purged).toBe(1);

        const left = await prisma.integrationWebhookEvent.findMany({ where: { id: { in: [old.id, young.id] } } });
        expect(left.map((r: { id: string; tenantId: string | null }) => r.id)).toEqual([young.id]);
    });
});
