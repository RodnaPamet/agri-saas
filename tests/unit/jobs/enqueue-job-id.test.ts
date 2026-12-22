/**
 * `enqueue` refuses a `jobId` containing a colon, naming the job.
 *
 * BullMQ would refuse most such ids itself, but its message is `Custom Id
 * cannot contain :`, which names neither the job nor the id. That message is
 * what made two broken call sites (push-summary, sync-pull) hard to see, so
 * `enqueue` refuses first and says which. It also refuses the three-part shape
 * BullMQ lets through for repeatable-job compatibility: whether a colon id
 * works should not depend on how many colons it has.
 *
 * BullMQ is mocked here because the property is `enqueue`'s, not BullMQ's. The
 * real-Queue behaviour is in `tests/integration/bullmq-real-api.test.ts`.
 */
const add = jest.fn(async (_name: string, _data: unknown, opts: { jobId?: string }) => ({
    id: opts.jobId ?? '1',
}));
jest.mock('bullmq', () => ({
    __esModule: true,
    Queue: jest.fn().mockImplementation(() => ({ add, close: jest.fn() })),
}));
jest.mock('@/lib/redis', () => ({
    __esModule: true,
    createRedisClient: () => ({}),
}));

import { enqueue, jobIdFor } from '@/app-layer/jobs/queue';

beforeEach(() => add.mockClear());

describe('enqueue and custom job ids', () => {
    it('refuses a colon id, naming the job, before BullMQ sees it', async () => {
        await expect(
            enqueue('push-summary', { tenantId: 't', recipientUserId: 'u', nightKey: 'n' }, {
                jobId: 'push-summary:t:u:n',
            }),
        ).rejects.toThrow(/enqueue\(push-summary\).*jobIdFor/);
        expect(add).not.toHaveBeenCalled();
    });

    it('refuses the three-part shape too', async () => {
        await expect(
            enqueue('person-push-summary', { recipientUserId: 'u', nightKey: 'n' }, {
                jobId: 'person-push-summary:u:n',
            }),
        ).rejects.toThrow(/jobIdFor/);
        expect(add).not.toHaveBeenCalled();
    });

    it('passes an id built by jobIdFor through unchanged (the control)', async () => {
        const jobId = jobIdFor('push-summary', 't', 'u', '2026-11-14');
        await enqueue('push-summary', { tenantId: 't', recipientUserId: 'u', nightKey: '2026-11-14' }, { jobId });
        expect(add).toHaveBeenCalledTimes(1);
        expect(add.mock.calls[0]![2]).toMatchObject({ jobId });
    });
});
