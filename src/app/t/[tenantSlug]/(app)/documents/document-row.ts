/**
 * What a document's row says about it, in the order the phone says it: gone or
 * kept until when, then its copy in Google Drive.
 */
export type Retention = 'P3M' | 'P6M' | 'P1Y' | 'P2Y' | 'P5Y' | 'NONE';
export const RETENTIONS: readonly Retention[] = ['P3M', 'P6M', 'P1Y', 'P2Y', 'P5Y', 'NONE'];

export interface HeldByLots {
    readonly lots: readonly { readonly id: string; readonly lotCode: string }[];
    /** There are more than are named. */
    readonly truncated: boolean;
    readonly unnamed: 'MODULE_OFF' | 'NOT_IN_PLAN' | 'NO_ACCESS' | null;
}

export interface DocumentRow {
    readonly id: string;
    /** Null once a person deleted it. */
    readonly name: string | null;
    readonly contentType: string;
    readonly sizeBytes: number;
    readonly uploadedAt: string;
    readonly uploadedBy: { readonly id: string; readonly name: string | null };
    /** A calendar day in the farm's time zone. */
    readonly expiresOn: string | null;
    readonly purgedAt: string | null;
    readonly purgeReason: 'EXPIRED' | 'DELETED' | null;
    readonly purgedBy: { readonly id: string; readonly name: string | null } | null;
    readonly mayDelete: boolean;
    /** The day until which a lot keeps it from being deleted. Absent from an older server. */
    readonly heldForLotUntil?: string | null;
    /** The lots it has to come off first, or why they are not named. */
    readonly heldByLots?: HeldByLots | null;
    /** `OFF`, `PENDING`, `COPIED` or `FAILED`. */
    readonly drive: { readonly state: string };
}

export interface DocumentList {
    readonly rows: readonly DocumentRow[];
    readonly truncated: boolean;
}

export interface DocumentSettings {
    readonly retention: Retention;
    readonly driveSync: boolean;
    readonly usedBytes: number;
    readonly limitBytes: number;
    readonly mayEdit: boolean;
    readonly google: { readonly connected: boolean };
}

/** The sentence for the row's state: a message key and what goes in it. */
export function documentStatus(row: DocumentRow): { key: string; day?: string; who?: string } {
    if (row.purgedAt === null) return row.expiresOn ? { key: 'expires', day: row.expiresOn } : { key: 'noExpiry' };
    if (row.purgeReason === 'DELETED') {
        const who = row.purgedBy?.name;
        return who ? { key: 'deletedBy', day: row.purgedAt, who } : { key: 'deleted', day: row.purgedAt };
    }
    // Its term ran out. The copy is what is left, when there is one.
    return row.drive.state === 'COPIED' ? { key: 'onlyInDrive' } : { key: 'expired', day: row.purgedAt };
}

export const RETENTION_MONTHS: Readonly<Record<Retention, number | null>> = {
    P3M: 3,
    P6M: 6,
    P1Y: 12,
    P2Y: 24,
    P5Y: 60,
    NONE: null,
};

/**
 * The day a document uploaded today would be deleted with no copy left
 * anywhere, or null when that cannot happen (owner, 2026-10-30: said before
 * the upload).
 *
 * `atLeast` is how many months it is kept whatever the farm's own term: a file
 * uploaded for a lot is linked to it at once, and that keeps it three years.
 */
export function lostOn(settings: DocumentSettings, today: Date, atLeast = 0): Date | null {
    const term = RETENTION_MONTHS[settings.retention];
    const months = term === null ? null : Math.max(term, atLeast);
    if (months === null || (settings.driveSync && settings.google.connected)) return null;
    const day = new Date(Date.UTC(today.getFullYear(), today.getMonth() + months, 1));
    // 31 August and three months is the last day of November.
    const last = new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth() + 1, 0)).getUTCDate();
    day.setUTCDate(Math.min(today.getDate(), last));
    return day;
}

/** The name a file starts with: its own, without the extension. */
export const nameOf = (fileName: string) => fileName.replace(/\.[^.]+$/, '') || fileName;
