/**
 * @jest-environment jsdom
 *
 * «За Вас» dates its rows in the reader's language (#3864): it called the
 * en-GB helper and showed "16 Apr 2026" inside a Bulgarian line.
 */
import { render, screen } from '@testing-library/react';

let mockLocale = 'bg';
jest.mock('next-intl', () => {
    const t = (key: string) => key;
    return { useLocale: () => mockLocale, useTranslations: () => t };
});
jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), refresh: jest.fn(), prefetch: jest.fn() }),
    usePathname: () => '/t/acme/channels/for-you',
    useSearchParams: () => new URLSearchParams(),
}));
jest.mock('swr', () => ({
    __esModule: true,
    default: () => ({
        data: {
            items: [{
                post: { id: 'p1', body: 'x', createdAt: '2026-04-16T08:00:00.000Z', deleted: false, author: null },
                channelId: 'c1',
                channelNameBg: 'Пшеница',
                channelNameEn: 'Wheat',
                reason: 'reply',
                parentPostId: null,
            }],
            hasMore: false,
        },
        isLoading: false,
        mutate: jest.fn(),
    }),
}));

import { ForYouClient } from '@/app/t/[tenantSlug]/(app)/channels/for-you/ForYouClient';

function show(locale: 'bg' | 'en') {
    mockLocale = locale;
    render(<ForYouClient tenantSlug="acme" />);
}

it('shows no English month to a Bulgarian reader', () => {
    show('bg');
    expect(screen.queryByText(/Apr/)).toBeNull();
    expect(screen.getByText(/^16\.04\.2026.*11:00/)).toBeInTheDocument();
});

it('keeps the English form for an English reader', () => {
    show('en');
    expect(screen.getByText('16 Apr 2026, 11:00')).toBeInTheDocument();
});
