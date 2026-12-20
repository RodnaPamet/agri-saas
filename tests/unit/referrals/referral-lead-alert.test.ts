/**
 * P10.5 §1b — `referral-lead-alert`, executed.
 *
 * The properties the coordinator asked for, each paired with its control:
 *   · ONE message per staff member per run, however many leads — a flood of
 *     anonymous form posts must not become a flood of mail;
 *   · the mail and the bell carry a COUNT, never a contact field;
 *   · leads are stamped only after somebody on staff was actually told;
 *   · no platform tenant configured ⇒ nobody is told and nothing is stamped,
 *     so configuring it later still alerts on what waited.
 */
let mockSlug: string | undefined = 'platform-hq';
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env');
    return {
        env: new Proxy(actual.env, {
            get: (target, prop) => (prop === 'PLATFORM_TENANT_SLUG' ? mockSlug : Reflect.get(target, prop)),
        }),
    };
});

const findLeads = jest.fn();
const findStaff = jest.fn();
const stamp = jest.fn(async (_args: unknown) => ({ count: 0 }));
const bell = jest.fn(async (args: { data: unknown[] }) => ({ count: args.data.length }));
jest.mock('@/lib/prisma', () => ({
    __esModule: true,
    default: {
        referralLead: { findMany: (a: unknown) => findLeads(a), updateMany: (a: unknown) => stamp(a) },
        tenantMembership: { findMany: (a: unknown) => findStaff(a) },
        notification: { createMany: (a: { data: unknown[] }) => bell(a) },
    },
}));
const send = jest.fn(async (_msg: { to: string; subject: string; text: string }) => undefined);
jest.mock('@/lib/mailer', () => ({
    sendEmailOrFail: (msg: { to: string; subject: string; text: string }) => send(msg),
}));

import { runReferralLeadAlert } from '@/app-layer/jobs/referral-lead-alert';

const STAFF = [
    { tenantId: 't-hq', userId: 'u-owner', user: { email: 'owner@example.test', uiLanguage: 'bg' } },
    { tenantId: 't-hq', userId: 'u-admin', user: { email: 'admin@example.test', uiLanguage: 'en' } },
];
const LEADS = Array.from({ length: 37 }, (_, i) => ({ id: `lead-${i}` }));

beforeEach(() => {
    mockSlug = 'platform-hq';
    findLeads.mockReset().mockResolvedValue(LEADS);
    findStaff.mockReset().mockResolvedValue(STAFF);
    stamp.mockReset().mockImplementation(async () => ({ count: LEADS.length }));
    bell.mockReset().mockImplementation(async (a) => ({ count: a.data.length }));
    send.mockReset().mockResolvedValue(undefined);
});

describe('referral-lead-alert', () => {
    it('sends ONE message per staff member for 37 leads, and stamps them all', async () => {
        const { result } = await runReferralLeadAlert();
        expect(send).toHaveBeenCalledTimes(2);
        expect(send.mock.calls.map(([m]) => m.to).sort()).toEqual(['admin@example.test', 'owner@example.test']);
        expect(bell).toHaveBeenCalledTimes(1);
        expect(bell.mock.calls[0]![0].data).toHaveLength(2);
        expect(stamp).toHaveBeenCalledTimes(1);
        expect(result.itemsActioned).toBe(37);
        // Staff are found in the platform tenant only.
        expect(JSON.stringify(findStaff.mock.calls[0]![0])).toContain('platform-hq');
    });

    it('carries a count and a console link, never a contact field', async () => {
        await runReferralLeadAlert();
        const text = send.mock.calls.map(([m]) => `${m.subject}\n${m.text}`).join('\n');
        expect(text).toContain('37');
        expect(text).toContain('/t/platform-hq/admin/referral-leads');
        // The query never selected a contact field to leak.
        expect(findLeads.mock.calls[0]![0]).toMatchObject({ select: { id: true } });
        expect(Object.keys((findLeads.mock.calls[0]![0] as { select: object }).select)).toEqual(['id']);
    });

    it('still stamps when mail fails but the bell rang — somebody was told', async () => {
        send.mockRejectedValue(new Error('smtp down'));
        await runReferralLeadAlert();
        expect(stamp).toHaveBeenCalledTimes(1);
    });

    it('stamps NOTHING when nobody could be told', async () => {
        send.mockRejectedValue(new Error('smtp down'));
        bell.mockRejectedValue(new Error('db down'));
        const { result } = await runReferralLeadAlert();
        expect(stamp).not.toHaveBeenCalled();
        expect(result.details).toMatchObject({ sendFailed: true });
    });

    it('tells nobody and stamps nothing without a platform tenant', async () => {
        mockSlug = undefined;
        await runReferralLeadAlert();
        expect(findLeads).not.toHaveBeenCalled();
        expect(send).not.toHaveBeenCalled();
        expect(stamp).not.toHaveBeenCalled();
    });

    it('sends nothing when nothing waits (the control for "one per run")', async () => {
        findLeads.mockResolvedValue([]);
        await runReferralLeadAlert();
        expect(send).not.toHaveBeenCalled();
        expect(bell).not.toHaveBeenCalled();
    });
});
