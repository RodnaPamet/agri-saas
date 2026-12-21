/**
 * The launch rollback mail (P11.8). Real catalogues, so a missing key would
 * surface as a dotted path in the subject (#2958's shape) and fail here.
 */
const staff = jest.fn();
jest.mock('@/lib/platform/platform-staff', () => ({ platformStaff: () => staff() }));
const send = jest.fn();
jest.mock('@/lib/mailer', () => ({ sendEmailOrFail: (...a: unknown[]) => send(...a) }));

import { notifyLaunchRollback } from '@/app-layer/usecases/launch-notify';

const person = (email: string | null, uiLanguage: string | null) => ({
    tenantId: 't',
    userId: email ?? 'x',
    user: { email, uiLanguage },
});

beforeEach(() => {
    jest.clearAllMocks();
    send.mockResolvedValue(undefined);
});

it.each(['rolled_back', 'dry_run', 'manual'] as const)('%s: each recipient in their own language', async (kind) => {
    staff.mockResolvedValue({ slug: 'p', staff: [person('bg@x.test', 'bg'), person('en@x.test', 'en')] });
    const res = await notifyLaunchRollback({ kind, reason: 'delivery', mode: 'launch', evidence: { deliveryP95Ms: 3100 } });
    expect(res.sent).toBe(2);
    const [bg, en] = send.mock.calls.map((c) => c[0]);
    expect(bg.to).toBe('bg@x.test');
    expect(en.to).toBe('en@x.test');
    for (const m of [bg, en]) {
        expect(m.purpose).toBe('launch-rollback');
        // Resolved copy, never a key.
        expect(m.subject).not.toMatch(/launchRollbackAlert\./);
        expect(m.text).not.toMatch(/launchRollbackAlert\./);
        expect(m.subject).toContain('launch');
        expect(m.text).toContain('delivery');
        expect(m.text).toContain('deliveryP95Ms: 3100');
        expect(m.text).toContain('/api/admin/launch');
    }
    expect(bg.subject).toMatch(/[А-Яа-я]/);
    expect(en.subject).not.toMatch(/[А-Яа-я]/);
});

it('skips a recipient with no address and keeps going after a failed send', async () => {
    staff.mockResolvedValue({ slug: 'p', staff: [person(null, 'bg'), person('a@x.test', 'bg'), person('b@x.test', 'en')] });
    send.mockRejectedValueOnce(new Error('smtp'));
    const res = await notifyLaunchRollback({ kind: 'manual', reason: 'r', mode: 'rehearsal' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(res.sent).toBe(1);
});

it('never throws: no platform tenant configured, or the staff read failing', async () => {
    staff.mockResolvedValue(null);
    await expect(notifyLaunchRollback({ kind: 'manual', reason: 'r', mode: 'launch' })).resolves.toEqual({ sent: 0 });
    staff.mockRejectedValue(new Error('db'));
    await expect(notifyLaunchRollback({ kind: 'manual', reason: 'r', mode: 'launch' })).resolves.toEqual({ sent: 0 });
    expect(send).not.toHaveBeenCalled();
});

it('moderation_backlog: resolved copy in both languages, asking for a moderator and NOT to re-open', async () => {
    staff.mockResolvedValue({ slug: 'p', staff: [person('bg@x.test', 'bg'), person('en@x.test', 'en')] });
    const res = await notifyLaunchRollback({
        kind: 'moderation_backlog',
        reason: 'moderationQueue',
        mode: 'launch',
        evidence: { oldestNoticeAgeMinutes: 1500 },
    });
    expect(res.sent).toBe(2);
    const [bg, en] = send.mock.calls.map((c) => c[0]);
    for (const m of [bg, en]) {
        expect(m.subject).not.toMatch(/launchRollbackAlert\./);
        expect(m.text).not.toMatch(/launchRollbackAlert\./);
        expect(m.text).toContain('moderationQueue');
        expect(m.text).toContain('oldestNoticeAgeMinutes: 1500');
        // The launch is still open, so the re-open instruction would be wrong.
        expect(m.text).not.toContain('POST /api/admin/launch');
    }
    expect(bg.subject).toMatch(/[А-Яа-я]/);
    expect(en.subject).not.toMatch(/[А-Яа-я]/);
});
