/**
 * Apply today's audit redaction to rows written before it existed.
 *
 * New rows are redacted by both writers, by FIELD NAME, so they can still quote
 * an email address typed into a name or a title. Older ones can still hold
 * protected values. This module cleans both. It rewrites the three columns that
 * may be rewritten:
 * `details`, `diffJson` and `metadataJson`. None of them is an input of the
 * row's hash (`canonical-hash.ts`), so every chain verifies exactly as before.
 * `detailsJson` IS hashed and is never touched; `hashedRowsStillHolding` says
 * how many rows that leaves.
 *
 * The JSON columns go through the writers' own functions, so there is one
 * definition of what is protected. `details` is prose, where a key-based rule
 * sees nothing; `cleanDetails` states what is decided there.
 *
 * Here and not under `src/`, because application code never updates this table
 * and `audit-immutability-guardrails` holds that. `scripts/redact-audit-log.ts`
 * is the only caller.
 */
import type { PrismaClient } from '@prisma/client';
import { protectedFieldsOf, redactProtectedValues, redactStoredDiff, REDACTED } from '@/lib/audit-redact';
import { verifyTenantChain, type TenantVerificationResult } from '@/lib/audit/verify';

/** Rows read, and at most rewritten, per transaction. */
const BATCH_SIZE = 500;

/** Bounded quantifiers, so one very long word cannot make the scan slow. */
const EMAIL = /[\p{L}\p{N}._%+-]{1,64}@(?:[\p{L}\p{N}-]{1,63}\.){1,8}\p{L}[\p{L}\p{N}-]{1,62}/gu;

const CONTEXT_MARK = 'Context: ';

/**
 * The sentences that once carried a value which is not an email address, taken
 * from the history of every audit call. Anchored at both ends and tied to
 * their entity, so nothing else can match. The fixed words stay readable.
 */
const SENTENCES: ReadonlyArray<{ entity: string; pattern: RegExp }> = [
    { entity: 'Evidence', pattern: /^(Evidence [A-Z_]+: )[\s\S]+?()$/ },
    { entity: 'Task', pattern: /^(Field operation (?:approved|sent back for changes): )[\s\S]+?()$/ },
    { entity: 'LeasePayment', pattern: /^(Recorded rent payment to )[\s\S]+( for season \d+)$/ },
];

export interface StoredAuditRow {
    id: string;
    entity: string;
    action: string;
    details: string | null;
    detailsJson: unknown;
    diffJson: unknown;
    metadataJson: unknown;
}

type Unhashed = Pick<StoredAuditRow, 'details' | 'diffJson' | 'metadataJson'>;

const removeEmails = (text: string): string => (text.includes('@') ? text.replace(EMAIL, REDACTED) : text);

/** An audit row never holds an address, whatever key it sits under. */
function removeEmailsDeep(value: unknown): unknown {
    if (typeof value === 'string') return removeEmails(value);
    if (Array.isArray(value)) return value.map(removeEmailsDeep);
    if (value === null || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, removeEmailsDeep(v)]));
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/**
 * `logEvent` stores `<sentence>\n\nContext: <json>`. The JSON half is a second
 * copy of `metadataJson`. Its newlines are escaped, so the LAST mark that
 * parses is the real one even if the sentence contains the same words.
 */
function splitDetails(details: string): { sentence: string; context: Record<string, unknown> | null } {
    const mark = details.lastIndexOf(CONTEXT_MARK);
    if (mark === 0 || (mark > 1 && details.slice(mark - 2, mark) === '\n\n')) {
        try {
            const context: unknown = JSON.parse(details.slice(mark + CONTEXT_MARK.length));
            if (context !== null && typeof context === 'object' && !Array.isArray(context)) {
                return { sentence: details.slice(0, mark), context: context as Record<string, unknown> };
            }
        } catch {
            // Not the writer's JSON: the whole text is treated as a sentence.
        }
    }
    return { sentence: details, context: null };
}

/**
 * Three rules, each safe to decide without reading the text:
 *   1. the JSON half goes through the writers' own redaction;
 *   2. an email address is recognisable by shape;
 *   3. the fixed sentences in `SENTENCES`.
 * Any other sentence is left as it is and counted by the caller.
 */
export function cleanDetails(entity: string, details: string): { text: string; decided: boolean } {
    const { sentence, context } = splitDetails(details);
    const gap = context && sentence.endsWith('\n\n') ? '\n\n' : '';
    const prose = gap ? sentence.slice(0, -gap.length) : sentence;

    const rule = SENTENCES.find((s) => s.entity === entity && s.pattern.test(prose));
    const cleanProse = removeEmails(rule ? prose.replace(rule.pattern, `$1${REDACTED}$2`) : prose);

    let tail = '';
    if (context) {
        const clean = removeEmailsDeep(redactProtectedValues(entity, context));
        // Keep the original bytes when nothing changed: a re-serialised copy
        // would count as an edit of a row that needed none.
        tail = CONTEXT_MARK + (same(context, clean) ? details.slice(sentence.length + CONTEXT_MARK.length) : JSON.stringify(clean));
    }
    return {
        text: cleanProse + gap + tail,
        decided: prose === '' || rule !== undefined || cleanProse !== prose || prose.includes(REDACTED),
    };
}

/** The unhashed columns as they would be written today; null when they already are. */
export function cleanRow(row: StoredAuditRow): Unhashed | null {
    const next: Unhashed = {
        details: row.details === null ? null : cleanDetails(row.entity, row.details).text,
        diffJson: removeEmailsDeep(redactStoredDiff(row.entity, row.diffJson)),
        metadataJson: removeEmailsDeep(redactProtectedValues(row.entity, row.metadataJson)),
    };
    const unchanged =
        next.details === row.details &&
        same(next.diffJson, row.diffJson) &&
        same(next.metadataJson, row.metadataJson);
    return unchanged ? null : next;
}

function hashedPayloadStillHolds(row: StoredAuditRow): boolean {
    const payload = row.detailsJson;
    if (!same(removeEmailsDeep(redactStoredDiff(row.entity, payload)), payload)) return true;
    // An entry with no payload of its own hashes its sentence instead.
    const legacy = (payload as { legacyText?: unknown } | null)?.legacyText;
    return typeof legacy === 'string' && cleanDetails(row.entity, legacy).text !== legacy;
}

export interface CleanReport {
    applied: boolean;
    rowsRead: number;
    /** Rows with something to redact: rewritten under `apply`, counted otherwise. */
    rowsToClean: number;
    byColumn: { details: number; diffJson: number; metadataJson: number };
    byEntity: Record<string, number>;
    /** Rows whose HASHED payload still holds a value. They cannot be changed. */
    hashedRowsStillHolding: number;
    /**
     * Sentences on entities that have protected fields and that no rule
     * covers, by action. A list to read by hand, not a list of findings.
     */
    sentencesNotDecided: Record<string, number>;
    tenantsTouched: number;
    /** Touched tenants whose chain verifies differently afterwards. Must be empty. */
    chainsChanged: string[];
    /** Touched tenants whose chain already had breaks before this run. */
    chainsBrokenBefore: string[];
}

const bump = (map: Record<string, number>, key: string): void => {
    map[key] = (map[key] ?? 0) + 1;
};

const breaksOf = (r: TenantVerificationResult): string =>
    JSON.stringify(r.breaks.map((b) => [b.rowId, b.breakType]));

/**
 * Rewrite one batch, in one transaction.
 *
 * `audit_log_immutable` refuses every UPDATE, for every role. The setting
 * below suspends ordinary triggers for THIS transaction only: it is reverted
 * at COMMIT or ROLLBACK, takes no table lock, and any other connection is
 * refused exactly as before, including while this one runs. The two
 * alternatives are wider: `ALTER TABLE … DISABLE TRIGGER` opens the table to
 * everybody and blocks audited writes until it commits, and a condition inside
 * the trigger would stay there for good.
 *
 * Only a superuser may change the setting, so a restricted application role is
 * refused before it writes anything. Three columns are named, and only by id.
 */
async function writeBatch(client: PrismaClient, rows: ReadonlyArray<{ id: string; next: Unhashed }>): Promise<void> {
    await client.$transaction(
        async (tx) => {
            await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = 'replica'`);
            for (const { id, next } of rows) {
                await tx.$executeRawUnsafe(
                    `UPDATE "AuditLog" SET "details" = $2, "diffJson" = $3::jsonb, "metadataJson" = $4::jsonb WHERE "id" = $1`,
                    id,
                    next.details,
                    next.diffJson === null ? null : JSON.stringify(next.diffJson),
                    next.metadataJson === null ? null : JSON.stringify(next.metadataJson),
                );
            }
        },
        { timeout: 60_000 },
    );
}

/**
 * Walk the log one tenant at a time, in id order.
 *
 * Resumable without a saved position: each batch commits alone, and a cleaned
 * row no longer matches, so a run that stopped half-way is simply run again.
 * Rows appended meanwhile were redacted by their writer, by field name; one that
 * quotes an email from a name or a title is cleaned by the next run.
 */
export async function cleanStoredAuditValues(
    client: PrismaClient,
    opts: { apply: boolean; tenantId?: string; batchSize?: number },
): Promise<CleanReport> {
    const take = opts.batchSize ?? BATCH_SIZE;
    const report: CleanReport = {
        applied: opts.apply, rowsRead: 0, rowsToClean: 0,
        byColumn: { details: 0, diffJson: 0, metadataJson: 0 }, byEntity: {},
        hashedRowsStillHolding: 0, sentencesNotDecided: {},
        tenantsTouched: 0, chainsChanged: [], chainsBrokenBefore: [],
    };

    const tenants = opts.tenantId
        ? [{ tenantId: opts.tenantId }]
        : await client.$queryRawUnsafe<Array<{ tenantId: string }>>(
              `SELECT DISTINCT "tenantId" FROM "AuditLog" ORDER BY 1`,
          );

    for (const { tenantId } of tenants) {
        const verify = () => verifyTenantChain(tenantId, { client, maxBreaks: 10_000 });
        let before: TenantVerificationResult | null = null;
        let touched = false;
        let after = '';
        for (;;) {
            const rows = await client.$queryRawUnsafe<StoredAuditRow[]>(
                `SELECT "id", "entity", "action", "details", "detailsJson", "diffJson", "metadataJson"
                 FROM "AuditLog" WHERE "tenantId" = $1 AND "id" > $2 ORDER BY "id" LIMIT $3`,
                tenantId, after, take,
            );
            if (rows.length === 0) break;
            after = rows[rows.length - 1].id;

            const batch: Array<{ id: string; next: Unhashed }> = [];
            for (const row of rows) {
                report.rowsRead += 1;
                if (hashedPayloadStillHolds(row)) report.hashedRowsStillHolding += 1;
                if (
                    row.details !== null &&
                    protectedFieldsOf(row.entity).size > 0 &&
                    !cleanDetails(row.entity, row.details).decided
                ) {
                    bump(report.sentencesNotDecided, `${row.entity} ${row.action}`);
                }
                const next = cleanRow(row);
                if (!next) continue;
                batch.push({ id: row.id, next });
                report.rowsToClean += 1;
                bump(report.byEntity, row.entity);
                for (const column of ['details', 'diffJson', 'metadataJson'] as const) {
                    if (!same(next[column], row[column])) report.byColumn[column] += 1;
                }
            }
            if (batch.length === 0) continue;
            touched = true;
            if (!opts.apply) continue;
            before ??= await verify();
            await writeBatch(client, batch);
        }

        if (touched) report.tenantsTouched += 1;
        if (before) {
            if (!before.valid) report.chainsBrokenBefore.push(tenantId);
            if (breaksOf(await verify()) !== breaksOf(before)) report.chainsChanged.push(tenantId);
        }
    }
    return report;
}
