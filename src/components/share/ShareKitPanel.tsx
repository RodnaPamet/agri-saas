'use client';

import { Heading } from '@/components/ui/typography';
import { useEffect, useState } from 'react';
// Nucleo, from each icon's FILE — the canonical family (`no-lucide`), and the
// file rather than the barrel so the anonymous page carries six icons, not all.
import { ArrowUpRight } from '@/components/ui/icons/nucleo/arrow-up-right';
import { Check } from '@/components/ui/icons/nucleo/check';
import { Download } from '@/components/ui/icons/nucleo/download';
import { Duplicate } from '@/components/ui/icons/nucleo/duplicate';
import { Msg } from '@/components/ui/icons/nucleo/msg';
import { PaperPlane } from '@/components/ui/icons/nucleo/paper-plane';

import { buttonVariants } from '@/components/ui/button-variants';
import { useCopyToClipboard } from '@/components/ui/hooks/use-copy-to-clipboard';
import { QrCode } from '@/components/ui/qr-code';
import { cn } from '@/lib/cn';
import type { ShareKit } from '@/lib/public-profile/share-links';

/**
 * The share kit — #2772 (P6.7), owner ruling 2026-12-20: "share kit only".
 *
 * One panel for the three places a farmer shares from: the public farm page
 * `/f/[handle]`, the profile editor once the farm is published, and an
 * exchange listing. Six affordances, each present only when it can work:
 *
 *   · the phone's own share sheet (`navigator.share`), when the browser has one
 *   · Viber — `viber://forward?text=`, a SCHEME link, so it is an anchor and
 *     never passes through `httpsUrl()`, which would correctly refuse it
 *   · WhatsApp — `https://wa.me/?text=`
 *   · copy — the url, or the message when there is no url
 *   · a QR of the url, never of the message (a scanner opens what it finds)
 *   · the A6 card, when the surface has one to print (`printHref`)
 *
 * ## Why this imports almost nothing
 *
 * It renders on `/f/[handle]`, an anonymous page the Lighthouse `public-farm`
 * leg checks for provider-only libraries (`check-public-chunk-payload.mjs`):
 * no toaster, no Radix, no SWR, no next-intl client runtime. So:
 *
 *   · **labels arrive as STRINGS**, resolved by whoever mounts the panel — the
 *     public page resolves them server-side, which is how `PublicFarmBody`
 *     already works;
 *   · **no `<Button>`** — it imports `Tooltip`, which is Radix. Plain elements
 *     wearing `buttonVariants` look identical and carry none of it;
 *   · **no toast** for "copied" — the copy button's own label changes, which
 *     is also the feedback a screen reader hears (`aria-live`);
 *   · `useCopyToClipboard` is imported from its FILE, not the hooks barrel, so
 *     the barrel's other hooks do not ride along.
 *
 * ## Telemetry is the caller's
 *
 * `onShared(channel)` fires after a channel was USED — not when the panel
 * renders, and not when the native sheet was dismissed. The panel does not
 * record anything itself, because the public page has no tenant and no
 * session to attribute a usage event to, and an event recorded without either
 * is one the ingest would drop anyway.
 */

export type ShareChannel = 'native' | 'viber' | 'whatsapp' | 'copy' | 'card';

export interface ShareKitLabels {
    readonly heading: string;
    readonly nativeShare: string;
    readonly viber: string;
    readonly whatsapp: string;
    /** «Копирай връзката» — used when the kit has a url. */
    readonly copyLink: string;
    /** «Копирай текста» — used when it has none. */
    readonly copyText: string;
    readonly copied: string;
    readonly qrTitle: string;
    /** Required only when `printHref` is given. */
    readonly printCard?: string;
    readonly printCardHint?: string;
}

export interface ShareKitPanelProps {
    readonly kit: ShareKit;
    readonly labels: ShareKitLabels;
    /** The A6 card's address, when this surface prints one. */
    readonly printHref?: string | null;
    /** The title handed to `navigator.share`. */
    readonly shareTitle?: string;
    readonly onShared?: (channel: ShareChannel) => void;
    readonly qrSize?: number;
    readonly className?: string;
    /** Prefix for element ids, so two panels on one page cannot collide. */
    readonly idPrefix?: string;
}

const ACTION = cn(buttonVariants({ variant: 'secondary', size: 'sm' }), 'w-full sm:w-auto');

export function ShareKitPanel({
    kit,
    labels,
    printHref,
    shareTitle,
    onShared,
    qrSize = 128,
    className,
    idPrefix = 'share-kit',
}: ShareKitPanelProps) {
    const { copy, copied } = useCopyToClipboard();
    // `navigator.share` is decided AFTER mount, never during render: the
    // server has no navigator, so reading it in render would paint a
    // different tree on the client and fail hydration.
    const [canNativeShare, setCanNativeShare] = useState(false);
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- a one-shot capability probe after mount; the server cannot answer it, so it cannot be initial state without a hydration mismatch
        setCanNativeShare(typeof navigator !== 'undefined' && typeof navigator.share === 'function');
    }, []);

    const nativeShare = async () => {
        try {
            await navigator.share({ title: shareTitle, text: kit.message });
            onShared?.('native');
        } catch {
            // Dismissing the sheet rejects with AbortError. That is the person
            // changing their mind, not a failure, and it is not a share.
        }
    };

    const copyValue = kit.url ?? kit.message;

    return (
        <section
            className={cn('flex flex-col gap-default', className)}
            aria-labelledby={`${idPrefix}-heading`}
        >
            <Heading level={2} id={`${idPrefix}-heading`}>
                {labels.heading}
            </Heading>

            {kit.url && <p className="break-all text-content-muted">{kit.url}</p>}

            <div className="flex flex-col gap-tight sm:flex-row sm:flex-wrap">
                {canNativeShare && (
                    <button
                        type="button"
                        id={`${idPrefix}-native`}
                        className={ACTION}
                        onClick={() => void nativeShare()}
                    >
                        <ArrowUpRight aria-hidden />
                        {labels.nativeShare}
                    </button>
                )}
                <a
                    id={`${idPrefix}-viber`}
                    href={kit.viber}
                    className={ACTION}
                    onClick={() => onShared?.('viber')}
                >
                    <Msg aria-hidden />
                    {labels.viber}
                </a>
                <a
                    id={`${idPrefix}-whatsapp`}
                    href={kit.whatsapp}
                    target="_blank"
                    rel="noopener noreferrer"
                    className={ACTION}
                    onClick={() => onShared?.('whatsapp')}
                >
                    <PaperPlane aria-hidden />
                    {labels.whatsapp}
                </a>
                <button
                    type="button"
                    id={`${idPrefix}-copy`}
                    className={ACTION}
                    onClick={() =>
                        void copy(copyValue, { onSuccess: () => onShared?.('copy') })
                    }
                >
                    {copied ? <Check aria-hidden /> : <Duplicate aria-hidden />}
                    <span aria-live="polite">
                        {copied ? labels.copied : kit.url ? labels.copyLink : labels.copyText}
                    </span>
                </button>
            </div>

            {kit.qrValue && (
                <QrCode value={kit.qrValue} size={qrSize} title={labels.qrTitle} />
            )}

            {printHref && labels.printCard && (
                <div className="flex flex-col gap-tight">
                    {/* A plain anchor with `download`: the route sends the
                        farm's own name in RFC 5987 `filename*`, and the
                        browser's download path keeps it. */}
                    <a
                        id={`${idPrefix}-card`}
                        href={printHref}
                        download
                        className="inline-flex items-center gap-tight underline underline-offset-2"
                        onClick={() => onShared?.('card')}
                    >
                        <Download aria-hidden className="h-4 w-4" />
                        {labels.printCard}
                    </a>
                    {labels.printCardHint && (
                        <span className="text-content-muted">{labels.printCardHint}</span>
                    )}
                </div>
            )}
        </section>
    );
}
