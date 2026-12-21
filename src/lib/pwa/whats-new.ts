/**
 * «Какво ново» — what changed since this person last looked (P11.5, #1202).
 *
 * ## The changelog is a checked-in file, newest first
 *
 * `whats-new.json` holds the entries. An entry's `id` is its VERSION — an ISO
 * date, not the package version, because `package.json` is bumped by the
 * release workflow on every merge and most merges change nothing a farmer
 * would notice. Writing an entry is the deliberate act of saying "this one is
 * worth interrupting somebody for". `tests/unit/pwa/whats-new.test.ts` holds
 * the file's shape: unique ids, newest first, both languages, the same number
 * of lines in each.
 *
 * ## Once per version per person, never on first install
 *
 * What this device last showed is remembered in localStorage, keyed by USER —
 * a shared phone handed to a second worker must not inherit the first one's
 * "seen". With no record at all this is a first run: the latest id is
 * recorded SILENTLY and nothing is shown, so a fresh install (or the day the
 * flag is switched on for somebody) never opens on a sheet about changes they
 * never saw the "before" of.
 *
 * A storage that cannot be READ is treated as a first run and not written —
 * which means it never shows. The alternative is showing on every launch,
 * because nothing can remember the dismissal, and that is worse than silence.
 *
 * It is per DEVICE as well as per person, by design: the record is on the
 * phone. A person with two phones sees an entry once on each that was already
 * set up — and never on one that is new.
 */
import changelog from './whats-new.json';

export interface WhatsNewEntry {
    readonly id: string;
    readonly bg: readonly string[];
    readonly en: readonly string[];
}

export const WHATS_NEW_ENTRIES: readonly WhatsNewEntry[] = (
    changelog as { entries: WhatsNewEntry[] }
).entries;

const STORAGE_PREFIX = 'agrent.whatsNew.seen.v1:';

export function whatsNewStorageKey(userId: string): string {
    return `${STORAGE_PREFIX}${userId}`;
}

interface KeyValueStore {
    getItem(key: string): string | null;
    setItem(key: string, value: string): void;
}

function safeStorage(): KeyValueStore | null {
    try {
        if (typeof window === 'undefined') return null;
        return window.localStorage;
    } catch {
        return null;
    }
}

/**
 * The entries to show, newest first, or `[]`.
 *
 * Pure over its inputs so the rule is testable without a DOM: `lastSeen`
 * `undefined` means the record could not be read at all, `null` means there
 * is none (a first run).
 */
export function pendingEntries(
    entries: readonly WhatsNewEntry[],
    lastSeen: string | null | undefined,
): readonly WhatsNewEntry[] {
    if (entries.length === 0) return [];
    if (lastSeen === undefined || lastSeen === null) return [];
    if (lastSeen === entries[0].id) return [];
    const idx = entries.findIndex((e) => e.id === lastSeen);
    // A record naming an entry this build no longer carries (pruned, or a
    // newer build's id on a rolled-back client) — show only the latest, never
    // the whole history.
    if (idx === -1) return entries.slice(0, 1);
    return entries.slice(0, idx);
}

/**
 * Decide what to show for `userId` on this device, recording a first run as
 * it goes. Never throws.
 */
export function takeWhatsNew(
    userId: string,
    entries: readonly WhatsNewEntry[] = WHATS_NEW_ENTRIES,
    storage: KeyValueStore | null = safeStorage(),
): readonly WhatsNewEntry[] {
    if (!storage || entries.length === 0) return [];
    let lastSeen: string | null;
    try {
        lastSeen = storage.getItem(whatsNewStorageKey(userId));
    } catch {
        return [];
    }
    if (lastSeen === null) {
        markWhatsNewSeen(userId, entries, storage);
        return [];
    }
    return pendingEntries(entries, lastSeen);
}

/** Remember that the latest entry has been shown. Never throws. */
export function markWhatsNewSeen(
    userId: string,
    entries: readonly WhatsNewEntry[] = WHATS_NEW_ENTRIES,
    storage: KeyValueStore | null = safeStorage(),
): void {
    if (!storage || entries.length === 0) return;
    try {
        storage.setItem(whatsNewStorageKey(userId), entries[0].id);
    } catch {
        // Quota or private mode. The sheet was shown; it may show once more.
    }
}

/** The lines for a locale. Anything but Bulgarian reads the English copy. */
export function entryLines(entry: WhatsNewEntry, locale: string): readonly string[] {
    return locale === 'bg' ? entry.bg : entry.en;
}
