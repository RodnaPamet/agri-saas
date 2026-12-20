/**
 * Agrent brand mark — the seedling glyph that replaces the placeholder "AG" /
 * legacy "IC" initials (#16).
 *
 * A single, self-contained SVG that inherits its colour from `currentColor`,
 * so it reads correctly in every context it's dropped into:
 *   - inside the top-chrome brand box (`NAV_BAR_BRAND_CLASS`) and the sidebar
 *     header box, both of which paint the logo's own gold (`--logo-tile-*`) as
 *     the BACKGROUND and set `--logo-seedling` (dark field green) as the
 *     foreground — the same in every theme, and the same as the phone's app
 *     icon (owner, 2026-12-20);
 *   - it carries no colour of its own, so it never fights the brand tokens.
 *
 * Decorative by default (`aria-hidden`): the accessible name lives on the
 * wrapping `<Link aria-label>` (top chrome) or the adjacent word-mark
 * (`tc('appName')`) in the sidebar. Pass a `title` only for a standalone use
 * that needs its own accessible name.
 *
 * This is a clean, on-brand placeholder mark (a seedling — growth /
 * agriculture); a bespoke wordmark logo can replace the paths later without
 * touching any call site.
 */

import { useId } from 'react';

export interface AgrentMarkProps {
    /** Sizing / positioning classes (e.g. `h-4 w-4`). */
    className?: string;
    /** When set, the mark becomes a labelled image instead of decorative. */
    title?: string;
}

export function AgrentMark({ className, title }: AgrentMarkProps) {
    return (
        <svg
            viewBox="0 0 24 24"
            className={className}
            fill="none"
            focusable="false"
            aria-hidden={title ? undefined : true}
            role={title ? 'img' : undefined}
        >
            {title ? <title>{title}</title> : null}
            {/* stem */}
            <path
                d="M12 21.5V11.5"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
            />
            {/* left leaf (lower) */}
            <path
                d="M11.6 13.4C11.2 10 8.4 7.9 4.6 8.2c.1 3.4 2.9 5.5 7 5.2Z"
                fill="currentColor"
            />
            {/* right leaf (upper) */}
            <path
                d="M12.4 11.6C12.1 7.7 15 5.4 19.4 5.2c.2 3.9-2.6 6.2-7 6.4Z"
                fill="currentColor"
            />
        </svg>
    );
}

/**
 * The full logo for the gold tile (owner, 2026-12-20: «Gold tile with furrows —
 * make the same for the app header»): the field furrows in the page
 * gradient's first green, solid (`--logo-seedling`; «the darkest green from
 * the web header gradient (most left)»), and the seedling in a green
 * gradient, dark field green at the stem (`--logo-seedling`) to a mid
 * green at the leaves (`--logo-seedling-top`).
 * The same drawing as the phone's app icon (agrent-ios `design/AppIcon.svg`).
 * It fills its box; the tile behind it paints the gold.
 */
export function AgrentLogoMark({ className, title }: AgrentMarkProps) {
    // A gradient is referenced by id, and the mark renders twice on a page
    // (sidebar and top bar), so the id is per instance.
    const gradient = `agrent-seedling-${useId().replace(/:/g, '')}`;
    return (
        <svg
            viewBox="0 0 512 512"
            className={className}
            focusable="false"
            aria-hidden={title ? undefined : true}
            role={title ? 'img' : undefined}
        >
            {title ? <title>{title}</title> : null}
            <defs>
                <linearGradient id={gradient} gradientUnits="userSpaceOnUse" x1="0" y1="244" x2="0" y2="116">
                    <stop offset="0" style={{ stopColor: 'var(--logo-seedling)' }} />
                    <stop offset="1" style={{ stopColor: 'var(--logo-seedling-top)' }} />
                </linearGradient>
            </defs>
            <g fill="none" style={{ stroke: 'var(--logo-seedling)' }} strokeWidth={22} strokeLinecap="round">
                <path d="M104 360 C 180 300, 332 300, 408 360" />
                <path d="M104 300 C 180 240, 332 240, 408 300" />
                <path d="M104 240 C 180 180, 332 180, 408 240" />
            </g>
            <g fill={`url(#${gradient})`}>
                <path d="M256 196 C 256 150, 232 120, 196 116 C 200 156, 224 184, 256 196 Z" />
                <path d="M256 196 C 256 150, 280 120, 316 116 C 312 156, 288 184, 256 196 Z" />
                <rect x="248" y="188" width="16" height="56" rx="8" />
            </g>
        </svg>
    );
}
