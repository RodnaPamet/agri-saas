/**
 * A `Json` column reads back exactly as it was written.
 *
 * The keys inside one are the writer's, so a key that shares a name with an
 * encrypted field carries no ciphertext of ours. The control is in the same
 * assertions: the encrypted columns of those very rows still decrypt.
 */
import { prisma } from '@/lib/prisma';
import { runWithAuditContext } from '@/lib/audit-context';
import { encryptField } from '@/lib/security/encryption';
import { DB_AVAILABLE } from './db-helper';

const describeFn = DB_AVAILABLE ? describe : describe.skip;
const TAG = `json-${Date.now()}`;

describeFn('Json columns and the decrypting read path', () => {
    let tenantId: string;
    let userId: string;
    const envelope = encryptField('text from another row');
    const metadataJson = { description: envelope, nested: [{ body: envelope }] };

    beforeAll(async () => {
        tenantId = (await prisma.tenant.create({ data: { name: TAG, slug: TAG } })).id;
        userId = (await prisma.user.create({ data: { email: `${TAG}@example.test` } })).id;
    });
    afterAll(() => prisma.$disconnect());

    const inTenant = <T>(fn: () => Promise<T>) =>
        runWithAuditContext({ tenantId, actorUserId: userId, source: 'api' }, fn);

    it('returns the document unchanged, directly and through a relation', async () => {
        await inTenant(async () => {
            const task = await prisma.task.create({
                data: {
                    tenantId, title: TAG, createdByUserId: userId,
                    description: 'my own text', metadataJson,
                    comments: { create: { tenantId, body: 'a comment', createdByUserId: userId } },
                },
            });
            expect(task.metadataJson).toEqual(metadataJson);
            expect(task.description).toBe('my own text');

            const comment = await prisma.taskComment.findFirstOrThrow({
                where: { taskId: task.id }, include: { task: true },
            });
            expect(comment.task.metadataJson).toEqual(metadataJson);
            // The relation itself is still decrypted.
            expect(comment.body).toBe('a comment');
            expect(comment.task.description).toBe('my own text');
        });
    });

    it('stores a document whose keys look like a nested write as it came', async () => {
        await inTenant(async () => {
            const document = { change: { create: { description: 'plain' } }, create: { description: 'plain' } };
            const { id } = await prisma.task.create({
                data: { tenantId, title: TAG, createdByUserId: userId, metadataJson: document },
            });
            const [raw] = await prisma.$queryRawUnsafe<Array<{ metadataJson: unknown }>>(
                'SELECT "metadataJson" FROM "Task" WHERE "id" = $1', id,
            );
            expect(raw.metadataJson).toEqual(document);
        });
    });

    it('never puts an encrypted column into the audit snapshot, however its text looks', async () => {
        await inTenant(async () => {
            const { id } = await prisma.task.create({
                data: { tenantId, title: TAG, createdByUserId: userId, description: 'first' },
            });
            // Submitted as text, so it is text: encrypted in the column, read
            // back as typed, and withheld from the audit snapshot.
            const updated = await prisma.task.update({ where: { id }, data: { description: envelope } });
            expect(updated.description).toBe(envelope);

            const row = await prisma.auditLog.findFirstOrThrow({
                where: { entityId: id, action: 'UPDATE' },
            });
            expect(row.diffJson).toMatchObject({ after: { description: '[REDACTED]' } });
        });
    });
});
