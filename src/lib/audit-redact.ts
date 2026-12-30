/**
 * Audit Redaction — strips sensitive fields from audit log payloads.
 *
 * This module ensures that secrets, tokens, passwords, and large blobs
 * are NEVER stored in plaintext in AuditLog entries.
 *
 * Usage:
 *   const safe = redactSensitiveFields(params.args.data);
 *   // safe object has secret values replaced with "[REDACTED]"
 */

import { createHash } from 'crypto';

import { ALL_ENCRYPTED_FIELD_NAMES, getEncryptedFields } from '@/lib/security/encrypted-fields';
import { PII_MANAGED_MODELS, _getPiiFieldMap } from '@/lib/security/pii-middleware';
import { OTHER_PERSON_REFERENCES } from '@/lib/privacy/personal-data-registry';

// ─── Sensitive field patterns (case-insensitive match) ───
const SENSITIVE_PATTERNS = [
    /password/i,
    /secret/i,
    /token/i,
    /apiKey/i,
    /api_key/i,
    /credential/i,
    /authorization/i,
    /cookie/i,
    /access_token/i,
    /accessToken/i,
    /refresh_token/i,
    /refreshToken/i,
    /private_key/i,
    /privateKey/i,
    /encryption/i,
    // UNANCHORED (#1935). `/hash$/i` missed exactly one column across all 910
    // in the schema: `UserMfaEnrollment.backupCodesHashJson`, whose name ends
    // in `Json`. MFA backup codes are short enough to be brute-forced from
    // their hashes offline, so that is the one miss that mattered. The 14
    // names the anchored form already covered are unaffected
    // (`passwordHash`, `tokenHash`, `keyHash`, `emailHash`, …).
    /hash/i,
    // Any column holding ciphertext. The module already INTENDED to cover
    // these — `secretEncrypted`, `accessTokenEncrypted`,
    // `refreshTokenEncrypted` and `auditStreamSecretEncrypted` were all
    // redacted before this line existed, but only by the accident of their
    // names containing `secret` or `token`. The three `*Encrypted` columns
    // whose names do NOT contain one were written to the audit row verbatim:
    // `Tenant.encryptedDek`, `Tenant.previousEncryptedDek` and
    // `NotificationOutbox.toEmailEncrypted`.
    //
    // MEASURED: a `Tenant.update` touching `encryptedDek` under an audit
    // context stored the wrapped DEK in BOTH `diffJson.after` and
    // `detailsJson.after`. It would then leave the server, because
    // `AuditLogRepository.list` did a `findMany` with no `select` (until
    // 2026-12-22), so
    // `GET /api/t/{slug}/audit-log` returned every column to any caller past
    // `assertCanAudit` — AUDITOR as well as ADMIN, and an AUDITOR is a
    // read-only role that is explicitly not a key holder.
    //
    // AND THE SECOND NUMBER, which is what right-sizes this: **0 of 1045**
    // production audit rows carry any of the three columns (counted
    // 2026-10-15 with the owner's authorisation). The reason is structural,
    // not luck — `DIFF_ACTIONS` is `['update', 'upsert']`, and every real
    // writer of these columns uses `updateMany` or `create`:
    // `tenant-key-manager.ts` backfills with `updateMany` and rotates with
    // `updateMany`, so no `after` snapshot is ever built. The leak needs a
    // plain `update` or `upsert` on a ciphertext column, which no current
    // path performs.
    //
    // So this is hardening ahead of a refactor, not an incident, and no
    // remediation of existing rows is needed. Worth keeping precisely
    // because the thing standing between the DEK and the audit log is one
    // `updateMany` that a future change has every reason to make a plain
    // `update`.
    //
    // Redacting costs the trail nothing: `changedFields` still records that
    // the column changed, and the value was opaque to every reader without
    // the KEK anyway. The one thing to watch is a future BOOLEAN named
    // `isEncrypted`, which this would redact pointlessly; there is no such
    // column in the schema today (measured across all 910 field names).
    /encrypted/i,
    /^salt$/i,
    /^ssn$/i,
    // #3463 — `AccessKey.code`, the one column of that name: an unused key is
    // something anyone reading the audit trail could spend. Exact, so a nested
    // `errorCode` or `lotCode` is untouched.
    /^code$/i,
    // ── AI prompt/response fields (feat/ai-guardrails) ──
    // Never store the raw prompt/response/messages of an AI call in an
    // audit row. These are ANCHORED so that they alone do not match
    // `promptHash`.
    //
    // CORRECTION (#1935): the anchoring did not achieve what its note
    // claimed. It read "so they DON'T match `promptHash` (which is safe to
    // store + is the correlation key)" — but `/hash/i` above matches
    // `promptHash` and redacts it, so the correlation key has never reached
    // an audit diff. The anchoring protected it from one pattern while
    // another took it.
    //
    // Left redacted, deliberately, rather than exempted: a prompt is
    // low-entropy enough that its hash confirms a guess offline, so "safe to
    // store" overstates it — and the correlation use case is served by
    // `AiCall.promptHash` itself, which is where the value belongs. Pinned
    // by `audit-redaction-covers-the-schema` so this stays a decision
    // instead of drifting back into a comment that describes the opposite of
    // what the code does.
    /^prompt$/i,
    /^rawPrompt$/i,
    /^response$/i,
    /^rawResponse$/i,
    /^completionText$/i,
    /^messages$/i,
];

// ─── Large blob field patterns (content that should be summarized, not stored) ───
const BLOB_PATTERNS = [
    /contentText/i,
    /bodyHtml/i,
    /rawContent/i,
    /fileContent/i,
    /base64/i,
    /binaryData/i,
];

/** Maximum string length before treating as a blob */
const BLOB_SIZE_THRESHOLD = 2048;

export const REDACTED = '[REDACTED]';

// ─── Fields the database stores encrypted ───
//
// The name patterns above answer "is this a CREDENTIAL". They cannot answer
// "is this a value we encrypt at rest": `lessorName`, `eik`, `phone` and
// `terms` look like ordinary columns. An audit row is plaintext, immutable and
// outlives an erasure, so copying one of those values into it undoes the
// encryption of the column it came from.
//
// So the second list is not a list: it is READ from the two manifests that
// decide what is encrypted, `ENCRYPTED_FIELDS` and the PII map. A field added
// to either is covered here the day it is declared. The field NAME stays —
// `changedFields` is what an auditor needs, the value is in the row itself.

const PROTECTED_BY_MODEL = new Map<string, ReadonlySet<string>>();

/**
 * Columns somebody types freely and that often hold a PERSON's name (#3812): a
 * counterparty or supplier can be trading in their own name, a file is called
 * whatever its owner called it, an evidence title defaults to that file name,
 * and `owner` is the old free-text responsible person.
 *
 * An entry names the record by id instead (`lib/audit/subject-refs.ts`).
 *
 * Deliberately NOT here: the name of an asset, a block, a parcel, a lot, a
 * product, a season or a task. Those name a thing, the entry is unreadable
 * without them, and a person's name in one is an accident rather than its
 * purpose. The reasons are in `docs/implementation-notes/2026-12-28-audit-free-text-names.md`.
 */
export const FREE_TEXT_NAMES: Readonly<Record<string, readonly string[]>> = {
    Contract: ['counterparty'],
    CostEntry: ['supplier'],
    Asset: ['owner'],
    Evidence: ['title', 'fileName', 'content', 'owner'],
    FileRecord: ['originalName'],
};

/**
 * Plaintext columns that hold a PERSON's data and are not in either manifest
 * (2026-12-22). An audit diff is hash-chained and outlives an erasure, so the
 * value never goes in; `changedFields` still says the column changed.
 *
 * - Every `OTHER_PERSON_REFERENCES` column that holds a contact, name or
 *   address, i.e. all but an id (`…Id` / `…ById`, which names a row) and
 *   `NOT_A_PERSON`. A listing edit sends every field, so a price-only change
 *   used to copy the seller's phone (`ExchangeListing.sellerContact`) into the
 *   chain. Derived, so a column classified there is covered here with no
 *   second list.
 * - A member's plant-protection certificates, on the membership in clear. A
 *   spray entry snapshots them into `conditionsJson` (as `operatorCertNo`,
 *   `agronomistCertNo`, `agronomistName`), which a nested walk reaches through
 *   `ANY_PROTECTED_FIELD`.
 * - `FREE_TEXT_NAMES`, below.
 */
const PERSON_DATA_FIELDS: ReadonlyMap<string, readonly string[]> = (() => {
    const byModel = new Map<string, string[]>([
        ['TenantMembership', ['applicatorCertNo', 'applicatorCertUntil', 'agronomistCertNo', 'agronomistName']],
        ...Object.entries(FREE_TEXT_NAMES).map(([model, columns]) => [model, [...columns]] as [string, string[]]),
    ]);
    for (const [key, entry] of Object.entries(OTHER_PERSON_REFERENCES)) {
        if (entry.decision === 'NOT_A_PERSON') continue;
        const [model, column] = key.split('.') as [string, string];
        if (/(Id|ById)$/.test(column)) continue;
        byModel.set(model, [...(byModel.get(model) ?? []), column]);
    }
    return byModel;
})();
const NESTED_PERSON_DATA_FIELDS = [
    'operatorCertNo', 'applicatorCertNo', 'agronomistCertNo', 'agronomistName',
    // `supplier` is also how a lot keeps who delivered it (`attributesJson`).
    // Not `title`, `content` or `owner`: nested, those name ordinary things too.
    'counterparty', 'supplier', 'fileName', 'originalName',
];

function piiFields(model: string): string[] {
    return (_getPiiFieldMap(model) ?? []).map((spec) => spec.plain);
}

/**
 * The fields of one model whose values must not reach an audit row: those
 * encrypted at rest, and the plaintext person data in `PERSON_DATA_FIELDS`.
 */
export function protectedFieldsOf(model: string): ReadonlySet<string> {
    let fields = PROTECTED_BY_MODEL.get(model);
    if (!fields) {
        fields = new Set([
            ...(getEncryptedFields(model) ?? []),
            ...piiFields(model),
            ...(PERSON_DATA_FIELDS.get(model) ?? []),
        ]);
        PROTECTED_BY_MODEL.set(model, fields);
    }
    return fields;
}

/**
 * Every protected name, whatever the model. Used for a nested relation, where
 * the payload no longer says which model the object belongs to: over-redacting
 * a nested `name` costs a reader one join, under-redacting is a disclosure.
 */
const ANY_PROTECTED_FIELD: ReadonlySet<string> = new Set([
    ...ALL_ENCRYPTED_FIELD_NAMES,
    ...PII_MANAGED_MODELS.flatMap(piiFields),
    ...NESTED_PERSON_DATA_FIELDS,
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object') return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Replace the protected values of `model` anywhere inside an audit payload.
 *
 * Runs in the audit writers themselves, so a call site that hands over a whole
 * patch object cannot store one. Shape-preserving: keys, null, '' and
 * booleans/numbers stay, so `{ hasResolution: true }` and "the field was
 * cleared" remain readable. It works by KEY, so it cannot see a value
 * interpolated into a sentence; `audit-calls-carry-no-protected-values` is the
 * half that reads the call sites for that.
 */
export function redactProtectedValues<T>(model: string, value: T): T {
    const fields = protectedFieldsOf(model);
    if (fields.size === 0) return value;
    return walkProtected(fields, value) as T;
}

/**
 * The same rule for a diff that is ALREADY stored (`{ changedFields, after }`).
 *
 * New diffs pass `redactSensitiveFields`, which switches to
 * `ANY_PROTECTED_FIELD` below the top level. That function also summarises
 * arrays and long strings, so running it a second time would lose data; this
 * applies its two field sets and nothing else.
 */
export function redactStoredDiff<T>(model: string, diff: T): T {
    const own = redactProtectedValues(model, diff);
    if (!isPlainObject(own) || !isPlainObject(own.after)) return own;
    const after = Object.fromEntries(
        Object.entries(own.after).map(([key, item]) => [key, walkProtected(ANY_PROTECTED_FIELD, item)]),
    );
    return { ...own, after } as T;
}

function walkProtected(fields: ReadonlySet<string>, value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => walkProtected(fields, item));
    if (!isPlainObject(value)) return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
        const carriesText =
            (typeof item === 'string' && item !== '') || (item !== null && typeof item === 'object');
        out[key] = fields.has(key) && carriesText ? REDACTED : walkProtected(fields, item);
    }
    return out;
}

/**
 * Check if a field name matches any sensitive pattern.
 */
export function isSensitiveField(fieldName: string): boolean {
    return SENSITIVE_PATTERNS.some((pattern) => pattern.test(fieldName));
}

/**
 * Check if a field name matches a blob pattern.
 */
export function isBlobField(fieldName: string): boolean {
    return BLOB_PATTERNS.some((pattern) => pattern.test(fieldName));
}

/**
 * Summarize a large blob value: returns length + SHA256 hash prefix.
 */
function summarizeBlob(value: string): string {
    const hash = createHash('sha256').update(value).digest('hex').substring(0, 12);
    return `[BLOB len=${value.length} sha256=${hash}...]`;
}

/**
 * Redact sensitive fields from a data object.
 * Returns a new object with sensitive values replaced and blobs summarized.
 *
 * - Sensitive fields → "[REDACTED]"
 * - With `model`: a field that model stores encrypted → "[REDACTED]", and any
 *   encrypted field name inside a nested relation likewise
 * - Large strings (>2KB) or blob fields → "[BLOB len=N sha256=abc...]"
 * - Nested objects are processed recursively (max depth 3)
 * - Arrays are NOT expanded (replaced with count summary)
 * - null/undefined values are preserved as-is
 */
export function redactSensitiveFields(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    data: Record<string, any> | null | undefined,
    depth: number = 0,
    model?: string,
// eslint-disable-next-line @typescript-eslint/no-explicit-any
): Record<string, any> | null {
    if (data == null) return null;
    if (typeof data !== 'object') return null;
    if (depth > 3) return { _truncated: true };

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result: Record<string, any> = {};
    const protectedFields =
        model === undefined ? null : depth === 0 ? protectedFieldsOf(model) : ANY_PROTECTED_FIELD;

    for (const [key, value] of Object.entries(data)) {
        // Skip Prisma internal fields
        if (key.startsWith('_')) continue;

        // Sensitive field → redact entirely
        if (isSensitiveField(key)) {
            result[key] = REDACTED;
            continue;
        }

        // Null/undefined → preserve
        if (value == null) {
            result[key] = value;
            continue;
        }

        // After the null check on purpose: "this field was cleared" is not a
        // disclosure and is worth reading in the trail.
        if (protectedFields?.has(key)) {
            result[key] = REDACTED;
            continue;
        }

        // String values
        if (typeof value === 'string') {
            if (isBlobField(key) || value.length > BLOB_SIZE_THRESHOLD) {
                result[key] = summarizeBlob(value);
            } else {
                result[key] = value;
            }
            continue;
        }

        // A Prisma Decimal (decimal.js) → its exact string. Recursing into one
        // stored its internals instead (`{"d":"[Array len=1]","e":1,"s":1}`
        // for 40), which says nothing about the value (A5, 2026-12-22).
        // Recognised by its `Symbol.toStringTag` (decimal.js sets 'Decimal'),
        // so this module needs no Prisma import.
        if (Object.prototype.toString.call(value) === '[object Decimal]') {
            result[key] = String(value);
            continue;
        }

        // Arrays → summarize, don't expand (could be huge)
        if (Array.isArray(value)) {
            result[key] = `[Array len=${value.length}]`;
            continue;
        }

        // Dates
        if (value instanceof Date) {
            result[key] = value.toISOString();
            continue;
        }

        // Nested objects → recurse
        if (typeof value === 'object') {
            result[key] = redactSensitiveFields(value, depth + 1, model);
            continue;
        }

        // Primitives (number, boolean)
        result[key] = value;
    }

    return result;
}

/**
 * Extract the list of changed field names from a Prisma update data object.
 * Filters out Prisma operator wrappers (set, increment, etc.) and returns
 * just the field names.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function extractChangedFields(data: Record<string, any> | null | undefined): string[] {
    if (data == null) return [];
    return Object.keys(data).filter((key) => !key.startsWith('_'));
}
