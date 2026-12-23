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

describe('moderation_backlog: a request to a person, in plain words', () => {
    const mails = async (mode: 'launch' | 'rehearsal', evidence: Record<string, unknown>) => {
        staff.mockResolvedValue({ slug: 'platforma', staff: [person('bg@x.test', 'bg'), person('en@x.test', 'en')] });
        const res = await notifyLaunchRollback({ kind: 'moderation_backlog', reason: 'moderationQueue', mode, evidence });
        expect(res.sent).toBe(2);
        return send.mock.calls.map((c) => c[0] as { subject: string; text: string });
    };
    const evidence = { breached: ['moderationQueue'], deliveryP95Ms: null, oldestNoticeAgeMinutes: 1610, waitingNotices: 3 };

    it('says how many wait, for how long and where to open them, in each language', async () => {
        const [bg, en] = await mails('launch', evidence);
        expect(bg.subject).toBe('Agrent: сигнал за съдържание чака повече от 26 часа');
        expect(en.subject).toBe('Agrent: a notice has been waiting for more than 26 hours');
        expect(bg.text).toContain('Чакащи сигнали: 3');
        expect(bg.text).toContain('Най-дълго чакане: повече от 26 часа');
        expect(en.text).toContain('Notices waiting: 3');
        expect(bg.text).toContain('Регистрацията остава отворена.');
        for (const m of [bg, en]) {
            expect(m.text).toMatch(/https?:\/\/\S+\/t\/platforma\/admin\/moderation(\s|$)/);
            expect(m.subject + m.text).not.toMatch(/launchRollbackAlert\.|[{}]/);
        }
    });

    it('carries no internal names, no empty figures and no instruction to re-open', async () => {
        for (const m of await mails('launch', evidence)) {
            expect(m.text).not.toMatch(/moderationQueue|P95|null|undefined|breached|api\/admin|DSA/);
            expect(m.text).not.toMatch(/проба|rehearsal/i);
        }
    });

    it('a rehearsal is named last, and still asks for the review', async () => {
        const [bg, en] = await mails('rehearsal', evidence);
        // Not first: read as "ignore this", it would lose a real report.
        expect(bg.text).toMatch(/^Някой е подал сигнал/);
        expect(bg.text).toMatch(/проба на пускането.*Сигналът може да е истински, затова го прегледайте\.$/);
        expect(en.text).toMatch(/rehearsal of the launch.*please review it\.$/);
        // Registration was never opened, so the mail must not say it stays open.
        expect(bg.text).not.toContain('остава отворена');
        expect(en.text).not.toContain('stays open');
    });

    it('still goes out, without the count, when the reports could not be counted', async () => {
        const [bg] = await mails('launch', { ...evidence, waitingNotices: null });
        expect(bg.text).not.toContain('Чакащи сигнали');
        expect(bg.text).toContain('повече от 26 часа');
    });
});
