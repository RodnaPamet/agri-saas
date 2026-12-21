/**
 * P11.2 — a job that runs out of attempts reaches Sentry; an attempt that
 * will be retried does not; and the payload never rides along.
 */
const captureError = jest.fn();
jest.mock('@/lib/observability/sentry', () => ({ captureError: (...a: unknown[]) => captureError(...a) }));

import { reportFinalFailure } from '@/lib/observability/job-failure-report';

describe('reportFinalFailure', () => {
    beforeEach(() => captureError.mockReset());

    it('reports the FINAL attempt, tagged with queue and job name only', () => {
        const err = new Error('boom');
        reportFinalFailure('agri-jobs', { name: 'person-push-send', attemptsMade: 3, opts: { attempts: 3 } }, err);
        expect(captureError).toHaveBeenCalledTimes(1);
        expect(captureError).toHaveBeenCalledWith(err, { route: 'job:agri-jobs:person-push-send' });
    });

    it('does not report an attempt that will be retried', () => {
        reportFinalFailure('agri-jobs', { name: 'x', attemptsMade: 1, opts: { attempts: 3 } }, new Error('e'));
        expect(captureError).not.toHaveBeenCalled();
    });

    it('a job with no attempts option is final after one try', () => {
        reportFinalFailure('agri-jobs', { name: 'x', attemptsMade: 1 }, new Error('e'));
        expect(captureError).toHaveBeenCalledTimes(1);
    });

    it('a failure with no job at all is still reported', () => {
        reportFinalFailure('agri-jobs', undefined, new Error('e'));
        expect(captureError).toHaveBeenCalledWith(expect.any(Error), { route: 'job:agri-jobs:unknown' });
    });

    it('never throws when the reporter does', () => {
        captureError.mockImplementation(() => { throw new Error('sentry down'); });
        expect(() => reportFinalFailure('q', undefined, new Error('e'))).not.toThrow();
    });
});
