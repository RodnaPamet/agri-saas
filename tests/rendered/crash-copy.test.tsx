/**
 * An error page speaks the viewer's language with no message provider mounted
 * (#3879). `next-intl` throws here on purpose: a boundary renders because
 * something failed, and one that needs the catalogue can fail with it.
 */
import { render, screen } from '@testing-library/react';
import * as React from 'react';
import { renderToString } from 'react-dom/server';

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock('next-intl', () => ({
    useTranslations: () => { throw new Error('no provider'); },
    useLocale: () => { throw new Error('no provider'); },
}));

import RootError from '@/app/error';
import GlobalError from '@/app/global-error';
import AppSectionError from '@/app/t/[tenantSlug]/(app)/error';
import { ErrorState } from '@/components/ui/error-state';
import { readCrashLocale } from '@/lib/i18n/crash-copy';

const speak = (locale: string | null) => {
    document.cookie = locale ? `NEXT_LOCALE=${locale}; path=/` : 'NEXT_LOCALE=; path=/; max-age=0';
};
let log: jest.SpyInstance;
beforeEach(() => { log = jest.spyOn(console, 'error').mockImplementation(() => {}); });
afterEach(() => { speak(null); document.documentElement.lang = ''; log.mockRestore(); });

const error = Object.assign(new Error('boom'), { digest: 'd1' });

it.each([
    ['bg', 'Нещо се обърка', 'Опитайте отново', 'Към таблото', 'Номер на грешката: d1'],
    ['en', 'Something went wrong', 'Try again', 'Go to Dashboard', 'Error ID: d1'],
])('the page boundaries in %s', (locale, heading, again, dashboard, id) => {
    speak(locale);
    for (const Boundary of [RootError, AppSectionError]) {
        const { unmount } = render(<Boundary error={error} reset={jest.fn()} />);
        expect(screen.getByText(heading)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: again })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: dashboard })).toBeInTheDocument();
        expect(screen.getByText(id)).toBeInTheDocument();
        unmount();
    }
});

it('the last-resort boundary, which replaces <html>, names its language too', () => {
    speak('bg');
    render(<GlobalError error={error} reset={jest.fn()} />, { container: document });
    expect(document.documentElement.lang).toBe('bg');
    expect(screen.getByRole('heading', { name: 'Нещо се обърка' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Опитайте отново' })).toBeInTheDocument();
});

it('<ErrorState> defaults follow the viewer and a caller still wins', () => {
    speak('bg');
    const { rerender } = render(<ErrorState onRetry={jest.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Нещо се обърка');
    rerender(<ErrorState title="Своя" retryLabel="Пак" onRetry={jest.fn()} />);
    expect(screen.getByRole('alert')).toHaveTextContent('СвояПак');
});

it('the cookie decides, then the page language, then English; the server render never throws', () => {
    document.documentElement.lang = 'bg';
    expect(readCrashLocale()).toBe('bg');
    speak('en');
    expect(readCrashLocale()).toBe('en');
    speak('de');
    expect(readCrashLocale()).toBe('bg');
    document.documentElement.lang = '';
    expect(readCrashLocale()).toBe('en');
    expect(renderToString(<ErrorState />)).toContain('Something went wrong');
});
