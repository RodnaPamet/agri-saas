/** @jest-environment jsdom */
/**
 * The banner said «somebody changed this» for a harvest that already had its
 * lot, with a «Keep mine» that could never work. It names the lot, and its
 * choices say what they do to the REST of the edit.
 */
import { fireEvent, render, screen } from '@testing-library/react';
import { NextIntlClientProvider } from 'next-intl';
import { OfflineConflictBanner } from '@/components/offline/OfflineConflictBanner';
import type { OutboxItem } from '@/lib/offline/outbox';
import { readCatalogue } from '../helpers/catalogue';

const parked = (code: string, details: Record<string, unknown>): OutboxItem => ({
    id: 'i1', url: '/api/t/x/journal/e1', method: 'PATCH', body: {}, label: 'Combined', createdAt: 1, attempts: 0,
    conflict: { status: 409, server: { error: { code, message: 'm', details } } },
});

describe('conflict banner', () => {
    const messages = readCatalogue('en');
    const copy = messages.offline.conflict as unknown as Record<string, string>;
    const show = (item: OutboxItem) => {
        const onResolve = jest.fn();
        render(
            <NextIntlClientProvider locale="en" messages={messages}>
                <OfflineConflictBanner conflicts={[item]} onResolve={onResolve} />
            </NextIntlClientProvider>,
        );
        return onResolve;
    };

    it('names the lot of a harvest that has one, and keeps the rest of the edit', () => {
        const onResolve = show(parked('JOURNAL_HARVEST_LOT_EXISTS', { lotCode: 'WHEAT-1' }));
        expect(screen.getByRole('alert')).toHaveTextContent('WHEAT-1');
        expect(screen.queryByText(copy.title)).toBeNull();
        fireEvent.click(screen.getByRole('button', { name: copy.harvestKeepRest }));
        expect(onResolve).toHaveBeenCalledWith('i1', 'keep-mine');
        fireEvent.click(screen.getByRole('button', { name: copy.harvestDropEdit }));
        expect(onResolve).toHaveBeenLastCalledWith('i1', 'take-server');
    });

    it('says to withdraw a harvest that is still in stock, and offers to send the edit again', () => {
        const onResolve = show(parked('JOURNAL_HARVEST_LOT_STANDS', { lotCode: 'WHEAT-1' }));
        expect(screen.getByText(copy.harvestStandsTitle)).toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent(/WHEAT-1.*Withdraw harvest/);
        fireEvent.click(screen.getByRole('button', { name: copy.harvestSendAgain }));
        expect(onResolve).toHaveBeenCalledWith('i1', 'keep-mine');
    });

    it('an ordinary conflict on an edit that carries a harvest says what «use server» would discard', () => {
        show({ ...parked('STALE_DATA', { currentVersion: 2 }), body: { title: 'x', harvest: { quantity: 4 } } } as OutboxItem);
        expect(screen.getByRole('alert')).toHaveTextContent(copy.harvestInside);
        expect(copy.harvestInside).toContain(`“${copy.takeServer}”`);
    });

    it('an ordinary conflict reads as before', () => {
        show(parked('STALE_DATA', { currentVersion: 2 }));
        expect(screen.queryByText(copy.harvestInside)).toBeNull();
        expect(screen.getByText(copy.title)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: copy.keepMine })).toBeInTheDocument();
    });
});
