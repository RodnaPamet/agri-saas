/**
 * The app-icon badge (P11.5, #1202) — one number on the home-screen icon.
 *
 * ## What the number is
 *
 * The sum of the SOURCES that report into this module: today the bell's
 * unread notifications for the farm in the URL, and the unread conversations
 * on the first page of the person's inbox. Each source owns its own number
 * and reports it with `reportBadgeSource`; this module only adds them up and
 * hands the total to the platform. A source that has not reported yet counts
 * as zero, so the badge never shows a number built from a fetch that has not
 * happened.
 *
 * It is a SIGNAL, not a ledger: both sources are bounded (the bell's list and
 * one inbox page), so a person with more than that sees the capped figure.
 * The platform renders large numbers as a dot on most launchers anyway.
 *
 * ## Degrades silently
 *
 * `navigator.setAppBadge` exists on Chromium desktop/Android installs and on
 * iOS 16.4+ home-screen web apps, and nowhere else. Where it is missing this
 * is a no-op, and a rejection (permission, not installed, a browser that
 * declares the method and refuses it) is swallowed: a badge is decoration,
 * and decoration must never surface an error or throw into render.
 *
 * ## Clearing
 *
 * A total of zero CLEARS the badge (`clearAppBadge`), never sets `0` — on
 * some launchers `setAppBadge(0)` leaves a dot behind. So reading the last
 * unread item is what removes the badge, through whichever source owns it.
 */

export type BadgeSource = 'notifications' | 'messages';

interface BadgeNavigator {
    setAppBadge?: (contents?: number) => Promise<void>;
    clearAppBadge?: () => Promise<void>;
}

const counts = new Map<BadgeSource, number>();
let lastApplied: number | null = null;
/**
 * Off until `<AppBadgeSync>` mounts, and it mounts only when
 * `pwa.app-integration` is on for this person. The bell reports its count
 * unconditionally (it does not know about the flag, and should not), so this
 * switch is what keeps a dark-launched feature from touching the icon.
 */
let enabled = false;

function badgeNavigator(): BadgeNavigator | null {
    if (typeof navigator === 'undefined') return null;
    return navigator as unknown as BadgeNavigator;
}

/** Whether this browser can badge the app icon at all. */
export function appBadgeSupported(): boolean {
    const nav = badgeNavigator();
    return typeof nav?.setAppBadge === 'function';
}

/** The current sum across every source that has reported. */
export function badgeTotal(): number {
    let total = 0;
    for (const n of counts.values()) total += n;
    return total;
}

/**
 * Hand a total to the platform. Exported for the tests; callers report a
 * source instead. Never throws, never rejects.
 */
export async function applyAppBadge(total: number): Promise<void> {
    const nav = badgeNavigator();
    if (!nav || typeof nav.setAppBadge !== 'function') return;
    try {
        if (total > 0) {
            await nav.setAppBadge(total);
        } else if (typeof nav.clearAppBadge === 'function') {
            await nav.clearAppBadge();
        } else {
            await nav.setAppBadge(0);
        }
    } catch {
        // Not installed, no permission, or a browser that declares the API and
        // refuses it. A badge is decoration; say nothing.
    }
}

/**
 * Report one source's unread count. `null` withdraws the source (it
 * unmounted, or it can no longer say), which counts as zero.
 *
 * Applies only when the TOTAL changes, so a source re-reporting the same
 * number on every poll does not call the platform every minute.
 */
export function reportBadgeSource(source: BadgeSource, count: number | null): void {
    if (count === null || !Number.isFinite(count) || count <= 0) counts.delete(source);
    else counts.set(source, Math.floor(count));
    if (!enabled) return;
    const total = badgeTotal();
    if (total === lastApplied) return;
    lastApplied = total;
    void applyAppBadge(total);
}

/**
 * Switch badging on or off for this page. On applies whatever the sources have
 * already reported; off clears the icon, so a flag switched off mid-session
 * does not leave the last number standing.
 */
export function setAppBadgeEnabled(on: boolean): void {
    enabled = on;
    lastApplied = on ? badgeTotal() : 0;
    void applyAppBadge(lastApplied);
}

/**
 * Clear every source and the badge — on sign-out, or when the flag that
 * mounts the badge is switched off for this person, so a number from a
 * session that has ended is not left on the icon.
 */
export function resetAppBadge(): void {
    counts.clear();
    lastApplied = 0;
    void applyAppBadge(0);
}

/** Test seam: forget every reported count without touching the platform. */
export function _resetAppBadgeStateForTesting(): void {
    counts.clear();
    lastApplied = null;
    enabled = false;
}
