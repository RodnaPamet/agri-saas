/**
 * Opening a never-scanned parcel's features queues ONE scan for it (#3575):
 * the job id is the parcel's, so repeated reads dedupe in the queue; and a
 * queue that cannot be reached never fails the read.
 */
jest.mock('@/app-layer/jobs/queue', () => ({ enqueue: jest.fn() }));

import { enqueue } from '@/app-layer/jobs/queue';
import { requestLandscapeScan } from '@/app-layer/usecases/landscape-feature-scan-request';
import { makeRequestContext } from '../helpers/make-context';

const mocked = enqueue as jest.Mock;
const ctx = makeRequestContext('READER', { tenantId: 't1' });

beforeEach(() => mocked.mockReset());

describe('requestLandscapeScan', () => {
    it("queues the parcel's scan under its own job id", async () => {
        mocked.mockResolvedValue({ id: 'landscape-scan-p1' });
        await expect(requestLandscapeScan(ctx, 'p1')).resolves.toBe(true);
        expect(mocked).toHaveBeenCalledWith('landscape-feature-scan', { tenantId: 't1', parcelId: 'p1' }, { jobId: 'landscape-scan-p1' });
    });

    it('a queue that cannot be reached answers false, never throws', async () => {
        mocked.mockRejectedValue(new Error('redis down'));
        await expect(requestLandscapeScan(ctx, 'p1')).resolves.toBe(false);
    });
});
