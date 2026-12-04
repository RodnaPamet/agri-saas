/**
 * #3344 — `hasSecret` says whether a secret is stored, measured not assumed.
 *
 * ## The defect, in three layers that agreed with each other
 *
 * `GET /admin/integrations` answered `hasSecret: true` and
 * `secretStatus: '••••••••'` for EVERY connection, hardcoded, under a comment
 * reading "secrets exist but are masked". The read could not have computed
 * them: `listIntegrationConnections` never selected `secretEncrypted`. And a
 * secret-less connection is creatable in one call — `upsertIntegrationConnection`
 * writes the column only when there is something to write, and `POST` requires
 * nothing but `provider` and `name`.
 *
 * The same response hands over a `webhookUrl`, and a webhook with no secret
 * cannot verify a signature: every delivery to that URL answers
 * `401 Webhook authentication failed`, which is the correct fail-closed
 * behaviour. So the two signals disagreed and the reassuring one was the
 * screen — the shape `api-key-availability.ts` records as "worse for them than
 * no feature at all".
 *
 * The admin page's column was a second hardcode, in the layer a human looks
 * at: `cell: () => <span>••••••••</span>`, a renderer taking no row, so it
 * showed a mask whatever was stored. Two constants agreeing with each other
 * and with nothing else.
 *
 * ## Why this test hits a real database
 *
 * The fix asks the DATABASE the question — `"secretEncrypted" IS NOT NULL` in
 * a raw statement, so the envelope never enters this process. A mocked client
 * would return whatever the double was told to, which is precisely the half
 * that cannot fail: the risk in a raw query is a column name that compiles and
 * does not exist. Only a real statement grades that.
 *
 * Both directions are asserted on the SAME call, because a derivation that
 * answered `false` for everything would satisfy "the secret-less one reads
 * false" perfectly.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { listIntegrationConnections } from '@/app-layer/usecases/integrations';
import { encryptField } from '@/lib/security/encryption';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const tenants: string[] = [];
const connections: string[] = [];

async function makeTenant(): Promise<string> {
    const id = `t-3344-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "Tenant"("id","name","slug","updatedAt") VALUES ($1,'Farm',$2,NOW())`,
        id, `f3344-${randomUUID()}`.slice(0, 40),
    );
    tenants.push(id);
    return id;
}

/** `secret: null` is the state `POST { provider, name }` leaves behind. */
async function makeConnection(
    tenantId: string, name: string, secret: string | null,
): Promise<string> {
    const id = `ic-3344-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "IntegrationConnection"
            ("id","tenantId","provider","name","isEnabled","configJson","secretEncrypted","updatedAt")
         VALUES ($1,$2,'github',$3,true,'{}'::jsonb,$4,NOW())`,
        id, tenantId, name, secret === null ? null : encryptField(secret),
    );
    connections.push(id);
    return id;
}

const ctxFor = (tenantId: string) =>
    ({ tenantId, userId: `u-3344-${randomUUID()}`, requestId: `r-${randomUUID()}`, role: 'ADMIN' }) as never;

describeFn('#3344 — a connection reports whether it HAS a secret', () => {
    let tenantId = '';
    let withSecret = '';
    let withoutSecret = '';

    beforeAll(async () => {
        await globalPrisma.$connect();
        tenantId = await makeTenant();
        withSecret = await makeConnection(tenantId, 'configured', '{"token":"t"}');
        withoutSecret = await makeConnection(tenantId, 'bare', null);
    });

    afterAll(async () => {
        if (connections.length) {
            await globalPrisma.$executeRawUnsafe(
                `DELETE FROM "IntegrationConnection" WHERE "id" = ANY($1::text[])`, connections);
        }
        // Tenants are LEFT BEHIND, for the reason the sibling suites record:
        // deleting one trips the immutable-audit-log trigger through
        // `AuditLog.tenantId`'s ON DELETE SET NULL.
        await globalPrisma.$disconnect();
    });

    it('answers TRUE for a stored secret and FALSE for an absent one, in one read', async () => {
        const rows = await listIntegrationConnections(ctxFor(tenantId));
        const byId = new Map(rows.map((r) => [r.id, r]));

        // Both halves, on the same call. `true` for everything was the
        // defect; `false` for everything would be the mirror of it, and a
        // one-sided assertion cannot tell either from a working derivation.
        expect(byId.get(withSecret)?.hasSecret).toBe(true);
        expect(byId.get(withoutSecret)?.hasSecret).toBe(false);
    });

    it('does not carry the ciphertext out of the database', async () => {
        // The point of asking the database for a boolean rather than
        // selecting the column. `secretEncrypted` is a name `audit-redact.ts`
        // strips on sight; a response shape that carries it is one leak away
        // from a log.
        const rows = await listIntegrationConnections(ctxFor(tenantId));
        expect(rows.length).toBeGreaterThan(0);
        for (const r of rows) {
            expect(Object.keys(r)).not.toContain('secretEncrypted');
            expect(JSON.stringify(r)).not.toContain('v1:');
            expect(JSON.stringify(r)).not.toContain('v2:');
        }
    });

    it('is scoped to the tenant — a second farm sees none of these', async () => {
        // The raw statement carries its own `tenantId` filter beside RLS, and
        // a derivation keyed on the wrong tenant would report `false` for
        // everything, which the first case would have caught only by luck.
        const other = await makeTenant();
        const rows = await listIntegrationConnections(ctxFor(other));
        expect(rows.map((r) => r.id)).toEqual([]);
    });
});
