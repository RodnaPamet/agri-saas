/**
 * The share kit panel, rendered — #2772.
 *
 * Run at BOTH viewports because the panel's actions stack on a phone and sit
 * in a row on a desktop, and the property under test — every channel present
 * and pointing at the same message — must hold for both layouts.
 *
 * Labels are plain strings (the panel takes no next-intl client, because it
 * renders on the anonymous `/f/[handle]` page), so this suite needs no i18n
 * mock at all — which is itself the thing worth pinning: if the panel grew a
 * `useTranslations` call, the import below would reach for a provider this
 * test never mounts.
 */
import { act, fireEvent, render, screen } from '@testing-library/react';

import { ShareKitPanel, type ShareKitLabels } from '@/components/share/ShareKitPanel';
import { shareKit, shareKitForMessage } from '@/lib/public-profile/share-links';
import { restoreViewport, setViewport } from './viewport';

const LABELS: ShareKitLabels = {
    heading: 'Споделете',
    nativeShare: 'Сподели…',
    viber: 'Изпрати във Viber',
    whatsapp: 'Изпрати в WhatsApp',
    copyLink: 'Копирай връзката',
    copyText: 'Копирай текста',
    copied: 'Копирано',
    qrTitle: 'QR код',
    printCard: 'Изтеглете визитка',
    printCardHint: 'PDF, A6',
};

const KIT = shareKit('pobeda', 'Стопанство Победа', 'https://app.agrent.bg');

const originalShare = Object.getOwnPropertyDescriptor(navigator, 'share');
const originalClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');

afterEach(() => {
    restoreViewport();
    if (originalShare) Object.defineProperty(navigator, 'share', originalShare);
    else delete (navigator as unknown as Record<string, unknown>).share;
    if (originalClipboard) Object.defineProperty(navigator, 'clipboard', originalClipboard);
});

describe.each(['mobile', 'desktop'] as const)('ShareKitPanel at %s', (viewport) => {
    beforeEach(() => setViewport(viewport));

    it('offers Viber, WhatsApp, copy and a QR, all carrying the same message', () => {
        render(<ShareKitPanel kit={KIT} labels={LABELS} />);

        const viber = screen.getByRole('link', { name: LABELS.viber });
        // A scheme link, as an anchor — never laundered through https.
        expect(viber.getAttribute('href')).toBe(KIT.viber);
        expect(viber.getAttribute('href')!.startsWith('viber://forward?text=')).toBe(true);

        const whatsapp = screen.getByRole('link', { name: LABELS.whatsapp });
        expect(whatsapp.getAttribute('href')).toBe(KIT.whatsapp);
        expect(whatsapp).toHaveAttribute('rel', 'noopener noreferrer');

        expect(screen.getByRole('button', { name: LABELS.copyLink })).toBeInTheDocument();
        expect(screen.getByRole('img', { name: LABELS.qrTitle })).toBeInTheDocument();
        expect(screen.getByText(KIT.url)).toBeInTheDocument();
    });

    it('shows the native share only where the browser has one, and counts it only on success', async () => {
        const share = jest.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'share', { value: share, configurable: true });
        const onShared = jest.fn();
        render(<ShareKitPanel kit={KIT} labels={LABELS} onShared={onShared} shareTitle="Победа" />);

        const button = await screen.findByRole('button', { name: LABELS.nativeShare });
        await act(async () => {
            fireEvent.click(button);
        });
        expect(share).toHaveBeenCalledWith({ title: 'Победа', text: KIT.message });
        expect(onShared).toHaveBeenCalledWith('native');
    });

    it('a dismissed native sheet is not a share', async () => {
        const share = jest.fn().mockRejectedValue(new DOMException('cancel', 'AbortError'));
        Object.defineProperty(navigator, 'share', { value: share, configurable: true });
        const onShared = jest.fn();
        render(<ShareKitPanel kit={KIT} labels={LABELS} onShared={onShared} />);
        await act(async () => {
            fireEvent.click(await screen.findByRole('button', { name: LABELS.nativeShare }));
        });
        expect(onShared).not.toHaveBeenCalled();
    });

    it('copies the URL, says so, and reports the channel', async () => {
        const writeText = jest.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        const onShared = jest.fn();
        render(<ShareKitPanel kit={KIT} labels={LABELS} onShared={onShared} />);
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: LABELS.copyLink }));
        });
        expect(writeText).toHaveBeenCalledWith(KIT.url);
        expect(await screen.findByText(LABELS.copied)).toBeInTheDocument();
        expect(onShared).toHaveBeenCalledWith('copy');
    });

    it('reports the messenger channels when used', () => {
        const onShared = jest.fn();
        render(<ShareKitPanel kit={KIT} labels={LABELS} onShared={onShared} />);
        fireEvent.click(screen.getByRole('link', { name: LABELS.viber }));
        fireEvent.click(screen.getByRole('link', { name: LABELS.whatsapp }));
        expect(onShared.mock.calls).toEqual([['viber'], ['whatsapp']]);
    });
});

describe('ShareKitPanel — what depends on the surface', () => {
    beforeEach(() => setViewport('mobile'));

    it('a kit with NO url shares text: no QR, and copy copies the message', async () => {
        const writeText = jest.fn().mockResolvedValue(undefined);
        Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
        const kit = shareKitForMessage('Продава: пшеница, 50 т', null);
        render(<ShareKitPanel kit={kit} labels={LABELS} />);

        expect(screen.queryByRole('img', { name: LABELS.qrTitle })).not.toBeInTheDocument();
        await act(async () => {
            fireEvent.click(screen.getByRole('button', { name: LABELS.copyText }));
        });
        expect(writeText).toHaveBeenCalledWith('Продава: пшеница, 50 т');
    });

    it('offers the A6 card only when the surface passes one', () => {
        const { rerender } = render(<ShareKitPanel kit={KIT} labels={LABELS} />);
        expect(screen.queryByRole('link', { name: LABELS.printCard })).not.toBeInTheDocument();

        const onShared = jest.fn();
        rerender(
            <ShareKitPanel kit={KIT} labels={LABELS} printHref="/card.pdf" onShared={onShared} />,
        );
        const card = screen.getByRole('link', { name: LABELS.printCard });
        expect(card).toHaveAttribute('href', '/card.pdf');
        expect(card).toHaveAttribute('download');
        fireEvent.click(card);
        expect(onShared).toHaveBeenCalledWith('card');
    });
});
