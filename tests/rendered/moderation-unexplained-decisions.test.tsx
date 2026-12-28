/**
 * @jest-environment jsdom
 *
 * «Решения без изложение на мотивите» on the moderation console (#3863): the
 * decisions nobody was told about, and the way from one of them to a queued
 * statement.
 */
import * as React from 'react';
import { ModerationActionKind, ReportSubjectKind } from '@prisma/client';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';

import { readCatalogue } from '../helpers/catalogue';

type Decision = {
    id: string; actionKind: string; subjectKind: string; subjectId: string;
    reportId: string | null; createdAt: string;
};
let unexplained: { data?: { decisions: Decision[] }; error?: Error; isLoading?: boolean } = {};
const mutated: string[] = [];
const requested = new Set<string>();
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string) => {
        requested.add(key);
        const mine = key.startsWith('/admin/moderation/unexplained-decisions') ? unexplained : {};
        return { data: undefined, error: undefined, isLoading: false, ...mine, mutate: async () => { mutated.push(key); } };
    },
}));
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/platform${p}`,
}));
const apiPost = jest.fn();
jest.mock('@/lib/api-client', () => ({ apiPost: (...a: unknown[]) => apiPost(...a) }));

import { HandlingStatsClient } from '@/app/t/[tenantSlug]/(app)/admin/moderation/HandlingStatsClient';
import { UNEXPLAINED_LIMIT } from '@/app/t/[tenantSlug]/(app)/admin/moderation/UnexplainedDecisions';
import { QueueStatementSchema } from '@/lib/schemas';

// English: the rendered project answers every translation from that catalogue.
const messages = readCatalogue('en');
const Q = messages.moderationQueue as unknown as {
    unexplained: Record<string, string> & { kind: Record<string, string> };
    statements: Record<string, string>;
    subjectKind: Record<string, string>;
};

const decision = (over: Partial<Decision> = {}): Decision => ({
    id: 'ma-1', actionKind: 'ACCOUNT_SUSPENDED', subjectKind: 'ACCOUNT', subjectId: 'u-suspended',
    reportId: null, createdAt: '2026-12-20T08:00:00.000Z', ...over,
});

function show() {
    return render(
        <NextIntlClientProvider locale="en" messages={messages} timeZone="Europe/Sofia">
            <HandlingStatsClient />
        </NextIntlClientProvider>,
    );
}
const section = () => within(document.getElementById('unexplained-decisions')!);
const field = (label: string) =>
    screen.getByLabelText(new RegExp(`^${label}\\s*\\*?$`)) as HTMLInputElement;

beforeEach(() => {
    unexplained = { data: { decisions: [] } };
    mutated.length = 0;
    requested.clear();
    apiPost.mockReset();
});

it('reads the session door', () => {
    show();
    expect([...requested]).toContain(`/admin/moderation/unexplained-decisions?limit=${UNEXPLAINED_LIMIT}`);
});

it('warns at the top and links down to the list', () => {
    unexplained = { data: { decisions: [decision()] } };
    show();
    const link = screen.getByRole('link', { name: Q.unexplained.noticeLink });
    expect(link.getAttribute('href')).toBe('#unexplained-decisions');
    expect(section().getByText(Q.unexplained.kind.ACCOUNT_SUSPENDED)).toBeTruthy();
    expect(section().getByText(/u-suspended/)).toBeTruthy();
});

it('says so when every decision has a statement, with no warning', () => {
    show();
    expect(section().getByText(Q.unexplained.empty)).toBeTruthy();
    expect(screen.queryByRole('link', { name: Q.unexplained.noticeLink })).toBeNull();
});

it('a list that could not be read is an error, never an empty list', () => {
    unexplained = { error: new Error('down') };
    show();
    expect(section().getByText(Q.unexplained.loadFailed)).toBeTruthy();
    expect(section().queryByText(Q.unexplained.empty)).toBeNull();
});

it('an account decision fills in the form, and the queued statement refreshes both lists', async () => {
    unexplained = { data: { decisions: [decision()] } };
    apiPost.mockResolvedValue({ statementId: 'sr-1' });
    show();
    fireEvent.click(section().getByRole('button', { name: Q.unexplained.prepare }));

    expect(field(Q.statements.actionIdLabel).value).toBe('ma-1');
    expect(field(Q.statements.recipientLabel).value).toBe('u-suspended');
    // What is left to write is where the cursor goes.
    expect(document.activeElement).toBe(field(Q.statements.bodyLabel));

    fireEvent.change(field(Q.statements.bodyLabel), { target: { value: 'Repeated misleading listings.' } });
    fireEvent.click(screen.getByRole('button', { name: Q.statements.queueSubmit }));
    await waitFor(() => expect(apiPost).toHaveBeenCalledTimes(1));
    const [url, payload] = apiPost.mock.calls[0];
    expect(url).toBe('/api/t/platform/admin/moderation/statements');
    expect(QueueStatementSchema.safeParse(payload).success).toBe(true);
    await waitFor(() => expect(mutated.some((k) => k.includes('unexplained-decisions'))).toBe(true));
    expect(screen.queryByText(Q.unexplained.preparedAccount)).toBeNull();
});

it('a content decision leaves the recipient to the moderator', () => {
    unexplained = {
        data: { decisions: [decision({ id: 'ma-2', actionKind: 'CONTENT_REMOVED', subjectKind: 'LISTING', subjectId: 'el-9' })] },
    };
    show();
    fireEvent.click(section().getByRole('button', { name: Q.unexplained.prepare }));
    expect(field(Q.statements.actionIdLabel).value).toBe('ma-2');
    // Never the listing's id: that would queue a legal notice to nobody.
    expect(field(Q.statements.recipientLabel).value).toBe('');
    expect(document.activeElement).toBe(field(Q.statements.recipientLabel));
    expect(screen.getByText(Q.unexplained.preparedContent)).toBeTruthy();
});

it('says when the list may be longer than what is shown', () => {
    unexplained = {
        data: { decisions: Array.from({ length: UNEXPLAINED_LIMIT }, (_, i) => decision({ id: `ma-${i}` })) },
    };
    show();
    expect(section().getByText(Q.unexplained.capped.replace('{count}', String(UNEXPLAINED_LIMIT)))).toBeTruthy();
});

it.each(['bg', 'en'] as const)('%s: every decision and subject the list can hold has a name', (locale) => {
    const q = readCatalogue(locale).moderationQueue as unknown as typeof Q;
    // Neither reaches the list: "looked and did nothing" explains nothing, and
    // a lifted suspension is not a gap.
    const kinds = Object.values(ModerationActionKind)
        .filter((k) => k !== 'NONE' && k !== 'ACCOUNT_SUSPENSION_LIFTED');
    expect(Object.keys(q.unexplained.kind).sort()).toEqual([...kinds].sort());
    for (const s of Object.values(ReportSubjectKind)) expect(q.subjectKind[s]).toBeTruthy();
});
