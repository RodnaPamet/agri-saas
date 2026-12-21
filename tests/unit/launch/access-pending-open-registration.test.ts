/**
 * `auth.open-registration` (P11.8): while ON, an ungranted account is let in
 * AND stamped, so a later rollback re-locks nobody who joined meanwhile (owner
 * ruling 2026-12-21, "STAMP"). While OFF, #3463's rule is exactly as before.
 */
const isFeatureEnabled = jest.fn();
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: (...a: unknown[]) => isFeatureEnabled(...a) }));

import { isAccessPending, OPEN_REGISTRATION_FLAG } from '@/lib/auth/access-pending';

function db(opts: { mechanisator?: boolean; stampThrows?: boolean } = {}) {
    return {
        tenantMembership: {
            findFirst: jest.fn().mockResolvedValue(opts.mechanisator ? { id: 'm1' } : null),
        },
        user: {
            updateMany: opts.stampThrows
                ? jest.fn().mockRejectedValue(new Error('db down'))
                : jest.fn().mockResolvedValue({ count: 1 }),
        },
    };
}

beforeEach(() => {
    isFeatureEnabled.mockReset();
});

describe('open registration OFF: #3463 unchanged', () => {
    beforeEach(() => isFeatureEnabled.mockResolvedValue(false));

    it('holds an ungranted non-mechanisator, and stamps nothing', async () => {
        const d = db();
        expect(await isAccessPending(d as never, 'u1', null)).toBe(true);
        expect(d.user.updateMany).not.toHaveBeenCalled();
    });

    it('asks the flag with a NULL user — a statement about the deployment', async () => {
        await isAccessPending(db() as never, 'u1', null);
        expect(isFeatureEnabled).toHaveBeenCalledWith(OPEN_REGISTRATION_FLAG, null);
        expect(OPEN_REGISTRATION_FLAG).toBe('auth.open-registration');
    });
});

describe('open registration ON', () => {
    beforeEach(() => isFeatureEnabled.mockResolvedValue(true));

    it('lets an ungranted account in AND stamps accessGrantedAt, only where NULL', async () => {
        const d = db();
        expect(await isAccessPending(d as never, 'u1', null)).toBe(false);
        expect(d.user.updateMany).toHaveBeenCalledTimes(1);
        const arg = d.user.updateMany.mock.calls[0][0];
        expect(arg.where).toEqual({ id: 'u1', accessGrantedAt: null });
        expect(arg.data.accessGrantedAt).toBeInstanceOf(Date);
    });

    it('a failed stamp still lets the person in for this token', async () => {
        expect(await isAccessPending(db({ stampThrows: true }) as never, 'u1', null)).toBe(false);
    });
});

describe('short-circuits never consult the flag', () => {
    it('an already-granted account', async () => {
        const d = db();
        expect(await isAccessPending(d as never, 'u1', new Date())).toBe(false);
        expect(isFeatureEnabled).not.toHaveBeenCalled();
        expect(d.tenantMembership.findFirst).not.toHaveBeenCalled();
    });

    it('an active mechanisator', async () => {
        const d = db({ mechanisator: true });
        expect(await isAccessPending(d as never, 'u1', null)).toBe(false);
        expect(isFeatureEnabled).not.toHaveBeenCalled();
        expect(d.user.updateMany).not.toHaveBeenCalled();
    });
});
