/**
 * @jest-environment jsdom
 *
 * Banning and lifting a ban from the «Сигнали» console (#3785), through the
 * real queue component and the real catalogues.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import * as React from 'react';

import { readCatalogue } from '../helpers/catalogue';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/platform/admin/moderation',
    useSearchParams: () => new URLSearchParams(),
}));

// The project-wide mock speaks English only; the channel's name is chosen by
// locale, so both are needed here.
let mockLocale: 'bg' | 'en' = 'en';
jest.mock('next-intl', () => {
    const { readCatalogue: read } = require('../helpers/catalogue') as typeof import('../helpers/catalogue');
    return {
        useLocale: () => mockLocale,
        useTranslations: (ns: string) => (key: string, values: Record<string, unknown> = {}) => {
            const hit = `${ns}.${key}`.split('.').reduce<unknown>(
                (o, k) => (o as Record<string, unknown> | undefined)?.[k], read(mockLocale));
            return String(hit ?? `${ns}.${key}`).replace(/\{(\w+)\}/g, (_m, k) => String(values[k]));
        },
    };
});

let mockNotice: Record<string, unknown> = {};
let mockTotal = 1;
/** What the route would return: at most `limit` of `mockTotal` notices. */
const mockPage = (key: string) =>
    Array.from({ length: Math.min(mockTotal, Number(/limit=(\d+)/.exec(key)?.[1])) }, (_, i) =>
        ({ ...mockNotice, id: i === 0 ? mockNotice.id : `cr-more-${i}` }));
const mutate = jest.fn(async () => undefined);
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string) => ({ data: { notices: mockPage(key) }, error: undefined, isLoading: false, mutate }),
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/platform${p}`,
}));
const apiPost = jest.fn();
const apiDelete = jest.fn();
jest.mock('@/lib/api-client', () => ({
    apiPost: (...a: unknown[]) => apiPost(...a),
    apiDelete: (...a: unknown[]) => apiDelete(...a),
}));

import { ModerationQueueClient } from '@/app/t/[tenantSlug]/(app)/admin/moderation/ModerationQueueClient';

const URL_BANS = '/api/t/platform/admin/moderation/channel-bans';
const CHANNEL = { channelNameBg: 'Пробен канал', channelNameEn: 'Trial channel' };

function mount(over: Record<string, unknown>, locale: 'bg' | 'en' = 'en') {
    mockNotice = {
        id: 'cr-1', createdAt: '2026-12-20T08:00:00.000Z', subjectKind: 'CHANNEL_POST', subjectId: 'cp-1',
        reasonCode: 'SPAM', status: 'ACTIONED', anonymous: true, detail: null, snapshot: null,
        subjectNoticeCount: 1, farm: null, latestAction: null,
        channelBan: { ...CHANNEL, banned: false, banActionId: null }, ...over,
    };
    mockLocale = locale;
    const messages = readCatalogue(locale);
    render(<ModerationQueueClient tenantSlug="platform" />);
    const q = messages.moderationQueue as unknown as {
        rationaleLabel: string; decide: string; channelBan: Record<string, string>;
    };
    return { q, ban: Object.fromEntries(Object.entries(q.channelBan).map(([k, v]) =>
        [k, v.replace('{channel}', locale === 'bg' ? CHANNEL.channelNameBg : CHANNEL.channelNameEn)])) };
}

const reason = (label: string, value: string) =>
    fireEvent.change(screen.getByRole('textbox', { name: new RegExp(label) }), { target: { value } });

beforeEach(() => {
    mockTotal = 1;
    mutate.mockClear();
    apiPost.mockReset().mockResolvedValue({});
    apiDelete.mockReset().mockResolvedValue({});
});

describe('a channel ban in the console', () => {
    it.each(['bg', 'en'] as const)('%s: bans the author from a decided notice, and only with a reason', async (locale) => {
        const { q, ban } = mount({}, locale);
        fireEvent.click(screen.getByRole('button', { name: ban.ban }));
        const submit = screen.getByRole('button', { name: ban.submitBan });
        expect(submit).toBeDisabled();
        reason(q.rationaleLabel, '  third time  ');
        fireEvent.click(submit);
        await waitFor(() => expect(mutate).toHaveBeenCalled());
        expect(apiPost).toHaveBeenCalledWith(URL_BANS, { reportId: 'cr-1', rationale: 'third time' });
        expect(apiDelete).not.toHaveBeenCalled();
    });

    it('shows a ban in force and lifts it by its action id, whatever the notice’s status', async () => {
        for (const status of ['RECEIVED', 'ACTIONED', 'REJECTED']) {
            apiDelete.mockClear();
            const { q, ban } = mount({ status, channelBan: { ...CHANNEL, banned: true, banActionId: 'ma-9' } });
            expect(screen.getByText(ban.inForce)).toBeInTheDocument();
            fireEvent.click(screen.getByRole('button', { name: ban.lift }));
            reason(q.rationaleLabel, 'appeal upheld');
            fireEvent.click(screen.getByRole('button', { name: ban.submitLift }));
            await waitFor(() => expect(apiDelete).toHaveBeenCalled());
            const [url, init] = apiDelete.mock.calls[0] as [string, { body: string }];
            expect(url).toBe(URL_BANS);
            expect(JSON.parse(init.body)).toEqual({ actionId: 'ma-9', rationale: 'appeal upheld' });
            expect(apiPost).not.toHaveBeenCalled();
            cleanup();
        }
    });

    it('offers no added ban on an undecided or rejected notice, nor where there is nobody to ban', () => {
        for (const over of [{ status: 'RECEIVED' }, { status: 'REJECTED' }, { channelBan: null }]) {
            const { ban } = mount(over);
            expect(screen.queryByRole('button', { name: ban.ban })).toBeNull();
            expect(screen.queryByText(ban.inForce)).toBeNull();
            cleanup();
        }
    });

    it('«Show more» reaches a notice beyond the first fifty, and goes away at the end', () => {
        mockTotal = 60;
        const { ban } = mount({});
        expect(screen.getAllByRole('button', { name: ban.ban })).toHaveLength(50);
        fireEvent.click(screen.getByRole('button', { name: 'Show more' }));
        expect(screen.getAllByRole('button', { name: ban.ban })).toHaveLength(60);
        expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull();
    });

    it('cancelling forgets the reason and the refusal', async () => {
        apiPost.mockRejectedValue(new Error('offline'));
        const { q, ban } = mount({});
        fireEvent.click(screen.getByRole('button', { name: ban.ban }));
        reason(q.rationaleLabel, 'spam');
        fireEvent.click(screen.getByRole('button', { name: ban.submitBan }));
        await screen.findByText(ban.failed);
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        fireEvent.click(screen.getByRole('button', { name: ban.ban }));
        expect(screen.queryByText(ban.failed)).toBeNull();
        expect(screen.getByRole('textbox', { name: new RegExp(q.rationaleLabel) })).toHaveValue('');
    });

    it('a refusal is shown, and the typed reason survives it', async () => {
        apiPost.mockRejectedValue({ code: 'CHANNEL_BAN_TARGET_NOT_FOUND', status: 400 });
        const { q, ban } = mount({});
        fireEvent.click(screen.getByRole('button', { name: ban.ban }));
        reason(q.rationaleLabel, 'spam');
        fireEvent.click(screen.getByRole('button', { name: ban.submitBan }));
        expect(await screen.findByText(ban.failed)).toBeInTheDocument();
        expect(screen.getByRole('textbox', { name: new RegExp(q.rationaleLabel) })).toHaveValue('spam');
        expect(mutate).not.toHaveBeenCalled();
    });
});
