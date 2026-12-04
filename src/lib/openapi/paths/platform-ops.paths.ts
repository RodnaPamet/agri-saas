/**
 * The PLATFORM-KEY operator surface — key rotation, lookup rehash, feature
 * flags, tenancy, diagnostics (#3080).
 *
 * Eight paths, fourteen operations. This is the door an operator opens with
 * `curl` and `PLATFORM_ADMIN_API_KEY`; it is not a tenant surface and no farm
 * administrator can reach it.
 *
 * ── MOST OF THESE HAVE A SESSION-GATED TWIN, AND THEY ARE NOT THE SAME DOOR ──
 *
 * `/api/t/{tenantSlug}/admin/feature-flags`, `.../admin/farm-claims` and
 * `.../admin/moderation/*` are already in this document. Those are the SECOND
 * door, added because a browser holds no platform key and shipping one into
 * every user's bundle would inline a platform credential. The rule the repo
 * states for it: a keyed route stays for scripts, and a session-gated sibling
 * serves the page.
 *
 * **The two doors do not accept the same things, and attribution is where it
 * shows.** A keyed route has no user in scope, so anything it records about
 * WHO acted has to come from the request — the farm-claim review route reads
 * `reviewedBy` from the BODY, meaning whoever holds the key types their own
 * name into the audit trail. The session doors take `ctx.userId`, and their
 * schemas have no such field. So when you add an operation here, check what
 * the keyed door accepts from the caller: #2735 is the credential model that
 * would make `moderatorRef` a person rather than a key generation.
 *
 * ── THE GATE'S TWO REFUSALS MEAN DIFFERENT THINGS, AND NEITHER IS THE HOUSE
 *    ERROR SHAPE ──
 *
 *   · **503 `Platform admin API not configured`** — `PLATFORM_ADMIN_API_KEY`
 *     is unset. The endpoint is not available at all, and this is NOT an
 *     authentication failure: retrying with a better key cannot help, and the
 *     fix is an operator setting the variable. A 401 here would send somebody
 *     looking for a credential problem that does not exist.
 *   · **401 `Unauthorized`** — a key was supplied and did not match. The
 *     comparison is timing-safe.
 *
 * Both arrive as a RAW `{ "error": "<message>" }` body, NOT the coded
 * `{ error: { code, message } }` envelope the rest of this API uses — the gate
 * returns before `withApiErrorHandling` can shape anything. So one operation
 * can answer in two different error shapes depending on whether the GATE or
 * the HANDLER refused, and a client that parses only the coded envelope will
 * fail to read the gate's answer.
 *
 * ── EVERY PATH HERE IS EDGE-PUBLIC EXCEPT `diagnostics`, AND MUST BE ──
 *
 * Measured by CALLING `isPublicPath`:
 *
 *   PUBLIC   key-rotation, key-rotation/repair-v2, lookup-rehash,
 *            feature-flags, feature-flags/cohorts, tenants,
 *            tenants/{slug}/transfer-ownership
 *   private  diagnostics
 *
 * The Edge calls `getToken()`, which understands only a NextAuth cookie, so an
 * `x-platform-admin-key` request is 401ed before the handler runs unless the
 * path is opened. That is the C.1a/b/c shape and this is its eighth instance
 * in the repo. `repair-v2` needed no new opening: it rides the parent's
 * CHILDREN prefix.
 *
 * **`diagnostics` is the odd one out in every respect** — see its operation.
 *
 * ── THREE SURFACES ROTATE A KEY, AND THEY ARE DIFFERENT KEYS ──
 *
 *   | path | moves | retire which variable |
 *   |---|---|---|
 *   | `key-rotation` | ciphertext onto the current master KEK | `DATA_ENCRYPTION_KEY_PREVIOUS` |
 *   | `lookup-rehash` | lookup HASHES onto the current HMAC key | `LOOKUP_HMAC_KEY_PREVIOUS` |
 *   | `key-rotation/repair-v2` | rows whose KEY CHOICE was wrong | nothing — see below |
 *
 * Rotating the master KEK moves ciphertext and leaves hashes alone; rotating
 * the lookup key moves hashes and leaves ciphertext alone. Running one when
 * you meant the other is the mistake the separate paths exist to make harder,
 * so do not fold them into one operation with a mode parameter.
 *
 * **`repair-v2` deliberately does NOT gate `previousKeyRetirable`.** A
 * misplaced `v2:` row is encrypted under a tenant DEK, and the rotation sweep
 * re-wraps that DEK under the new KEK — so the row stays decryptable and the
 * previous KEK can be retired with repair work still outstanding. Two
 * independent problems; its own field is `repairComplete`.
 *
 * ── `previousKeyRetirable` IS THE MOST DANGEROUS FIELD ON THIS SURFACE ──
 *
 * It is named for the DECISION rather than the measurement, because an
 * operator acts on it by deleting an environment variable — and a ciphertext
 * left under a deleted key is unreadable permanently. There is no undo.
 *
 * Three rules a client and a runbook both need:
 *
 *  1. **A filtered run can never say yes.** `remaining` is scoped to what the
 *     run swept: a filtered pass counts only its own columns and excludes the
 *     wrapped tenant DEKs. Its zero means "these columns are done".
 *     `POST /api/admin/key-rotation` got this wrong until #3355 — it derived
 *     the verdict from `remaining === 0` while the GET beside it had always
 *     applied the guard — and the fix ships with this documentation.
 *  2. **The wrapped DEKs are in NEITHER encryption manifest.** They are
 *     master-KEK ciphertext that the column union does not reach, which is how
 *     the field could once have said yes while every DEK still needed the old
 *     key. An unfiltered run folds them in; a filtered one does not, which is
 *     rule 1 again from the other side.
 *  3. **`lookupKeyPinned: false` changes what every lookup number MEANS.**
 *     With no pinned lookup key the hashes derive from the KEK and nothing can
 *     be stale, so `stale: 0` says "not applicable" rather than "finished".
 *
 * The lesson worth carrying: the two surfaces that get the verdict right ask a
 * purpose-built function for it (`lookupPreviousKeyRetirable`) or re-count
 * after the work; the one that was wrong derived it inline from a number whose
 * scope it had not checked.
 *
 * ── THE SWEEPS ARE SYNCHRONOUS LOOPS, NOT JOBS, AND THAT IS DELIBERATE ──
 *
 * Call POST until the relevant count reaches zero. Each pass is idempotent — a
 * row already on the current key is counted and left alone — so a re-run
 * converges rather than double-writing. They are not BullMQ jobs because an
 * operator mid-rotation wants to SEE progress and decide when to stop, and a
 * background job's completion is one more thing to go and check. Both carry
 * `maxDuration: 300`, since the 15s default would cut a real pass short.
 *
 * `collisions` on the rehash is the one result that is never a retry: each
 * entry means TWO rows claim one address, which needs a human.
 *
 * ── WRITES HERE APPEND TO THE PLATFORM AUDIT CHAIN, AFTER THE WORK ──
 *
 * `repair-v2` and `lookup-rehash` append to `PlatformAuditLog` once the pass
 * has finished, not before: an entry claiming a repair that then failed is
 * worse than no entry. The actor is a KEY GENERATION rather than a person,
 * for the reason above.
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { UpsertFlagBody } from '@/app-layer/schemas/feature-flag-admin.schemas';

import { op } from './helpers';

const TAGS = ['Platform operations'];

const PLATFORM_KEY = [{ platformAdminKey: [] }];

const GATE_REFUSALS = {
    401: {
        description:
            'A key was supplied and did not match. RAW body `{ "error": "Unauthorized" }`, '
            + 'not the coded envelope — the gate returns before the error handler shapes '
            + 'anything. The comparison is timing-safe.',
    },
    503: {
        description:
            '`PLATFORM_ADMIN_API_KEY` is UNSET, so the endpoint is unavailable — **not an '
            + 'authentication failure**. Retrying with a different key cannot help; an '
            + 'operator has to set the variable. RAW body '
            + '`{ "error": "Platform admin API not configured" }`.',
    },
} as const;

// ── Shared pieces ─────────────────────────────────────────────────────

const ColumnSweepResult = z
    .object({
        model: z.string(),
        column: z.string(),
        scanned: z.number().int().openapi({ description: 'Rows matching `v1:` examined.' }),
        rewritten: z.number().int().openapi({
            description: 'Rows re-encrypted under the current primary KEK.',
        }),
        alreadyPrimary: z.number().int().openapi({
            description: 'Already readable under the primary key — nothing to do.',
        }),
        errors: z.number().int().openapi({
            description: 'Failed to decrypt under EITHER key. Needs a human, not a retry.',
        }),
    })
    .openapi('KeyRotationColumnResult');

const RETIRABLE = z.boolean().openapi({
    description:
        '**The field an operator deletes an environment variable on, so read the rules '
        + 'first.** `true` means every master-KEK ciphertext in the deployment is readable '
        + 'under the CURRENT key, so `DATA_ENCRYPTION_KEY_PREVIOUS` can be removed — which '
        + 'is irreversible for anything still under it. NEVER true for a filtered run, '
        + 'whose zero means only "these columns are done".',
});

export function registerPlatformOpsPaths(registry: OpenAPIRegistry): void {
    // ── Master-KEK rotation ──────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/key-rotation',
        operationId: 'getKeyRotationStatus',
        summary: 'May `DATA_ENCRYPTION_KEY_PREVIOUS` be removed yet?',
        description:
            'The question an operator needs most, and one that was previously '
            + 'unanswerable: `encryptField` emits a `v1:` prefix, so a MIGRATED row is '
            + 'still `v1:` and the old instruction — "remove it once every tenant reports '
            + 'zero v1 rows" — named a count that never reaches zero. This reports how '
            + 'many `v1:` values are not yet readable under the PRIMARY key, which does '
            + 'have an end state.\n\n'
            + '`remaining` folds in the wrapped tenant DEKs, which are master-KEK '
            + 'ciphertext in NEITHER encryption manifest and so are invisible to the '
            + 'column union. Leaving them out is how the verdict could once have said yes '
            + 'while every DEK still needed the old key.\n\n'
            + '`misplacedV2` is reported so the work is discoverable here, but is '
            + 'deliberately NOT part of `remaining` or the verdict: a misplaced row is '
            + 'under a tenant DEK, which the rotation re-wraps, so it stays decryptable. '
            + 'Its repair is a separate path.',
        tags: TAGS,
        security: PLATFORM_KEY,
        query: z.object({
            only: z.string().optional().openapi({
                description:
                    'REPEATABLE, formatted `Model.column` — narrows the report so one '
                    + 'column can be watched draining. A pair that is not exactly two '
                    + 'dot-separated parts is silently ignored. **Any `only` makes the '
                    + 'report filtered, and a filtered report is never retirable.**',
            }),
        }),
        success: {
            status: 200,
            description: 'The outstanding work, and the verdict.',
            schema: z
                .object({
                    rotationInFlight: z.boolean().openapi({
                        description:
                            '`false` means no previous key is configured, so a sweep could not '
                            + 'move anything off an old key even if rows remain.',
                    }),
                    filtered: z.boolean().openapi({
                        description:
                            'True when `only` narrowed the report. **Load-bearing for reading '
                            + '`remaining`**, which is then scoped to those columns and excludes '
                            + 'the DEKs.',
                    }),
                    remaining: z.number().int().openapi({
                        description:
                            'Unreadable-under-primary values. On an unfiltered report this is '
                            + '`columnsRemaining + unwrappedDeks`; on a filtered one it is the '
                            + 'filtered columns alone.',
                    }),
                    columnsRemaining: z.number().int(),
                    unwrappedDeks: z.number().int().openapi({
                        description:
                            'Tenant DEKs still wrapped under the previous KEK. Always 0 on a '
                            + 'FILTERED report — not because there are none, but because a '
                            + 'filtered report makes no claim about them.',
                    }),
                    misplacedV2: z.number().int().openapi({
                        description:
                            'Rows under a tenant DEK on a global-KEK model. Reported here, '
                            + 'repaired elsewhere, and excluded from the verdict on purpose. '
                            + 'Always 0 on a filtered report.',
                    }),
                    previousKeyRetirable: RETIRABLE,
                    columns: z.array(z.unknown()).openapi({
                        description: 'Per-column outstanding counts.',
                    }),
                })
                .openapi('KeyRotationStatus'),
        },
        extraResponses: { ...GATE_REFUSALS },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/key-rotation',
        operationId: 'sweepKeyRotation',
        summary: 'Run one master-KEK rotation pass',
        description:
            '**Call until `remaining` is 0.** A synchronous, batched loop rather than a '
            + 'background job, because an operator mid-rotation wants to see progress and '
            + 'decide when to stop. Idempotent: a row already under the primary key is '
            + 'counted and left alone, so a re-run converges.\n\n'
            + 'An UNFILTERED pass also re-wraps the tenant DEKs, so one call can finish a '
            + 'master rotation without a tenant admin session.\n\n'
            + '`only` narrows the work — the recommended way to move one sensitive column '
            + 'first (`Account.accessTokenEncrypted`, third-party OAuth credentials) and '
            + 'see it finish before committing to the rest. A filter matching NO column is '
            + 'REFUSED rather than quietly run over nothing.\n\n'
            + '**`previousKeyRetirable` is false for any filtered pass (#3355).** It '
            + 'derived the verdict from `remaining === 0` alone until that fix, which told '
            + 'an operator running the recommended scoped sweep that the previous key was '
            + 'retirable while other columns and every DEK still needed it.\n\n'
            + 'An empty request body is accepted; a malformed one is a 400 and sweeps '
            + 'nothing. `maxDuration` is 300s — the 15s default would cut a real pass '
            + 'short.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: z
            .object({
                batchSize: z.number().int().min(1).max(2000).optional().openapi({
                    description:
                        'Rows per SELECT. Out of range is a 400 rather than a silent clamp.',
                }),
                only: z
                    .array(z.object({ model: z.string().max(64), column: z.string().max(64) }))
                    .max(64)
                    .optional()
                    .openapi({
                        description:
                            'Matched against the manifest union — it narrows work, it does not '
                            + 'discover it. A filter matching nothing is refused.',
                    }),
            })
            .openapi('KeyRotationSweepRequest'),
        success: {
            status: 200,
            description: 'What this pass did, and what is left.',
            schema: z
                .object({
                    rotationInFlight: z.boolean(),
                    filtered: z.boolean(),
                    columns: z.number().int(),
                    perColumn: z.array(ColumnSweepResult),
                    totalScanned: z.number().int(),
                    totalRewritten: z.number().int(),
                    totalAlreadyPrimary: z.number().int(),
                    totalErrors: z.number().int(),
                    deks: z
                        .object({
                            scanned: z.number().int(),
                            rewrapped: z.number().int(),
                            alreadyPrimary: z.number().int(),
                            errors: z.number().int(),
                        })
                        .openapi({
                            description:
                                'The tenant-DEK re-wrap, which is not a manifest column. Zero on '
                                + 'a filtered pass, which does not touch it.',
                        }),
                    remaining: z.number().int(),
                    durationMs: z.number().int(),
                    previousKeyRetirable: RETIRABLE,
                    manifests: z.array(z.string()).openapi({
                        description:
                            'Which encryption manifests the column union covers — surfaced '
                            + 'because the original defect was a sweep that silently knew only '
                            + 'one of the two.',
                    }),
                })
                .openapi('KeyRotationSweepResult'),
        },
        extraResponses: {
            400: {
                description:
                    'A malformed body, an out-of-range `batchSize`, or an `only` filter '
                    + 'matching no column. Nothing is swept.',
            },
            ...GATE_REFUSALS,
        },
    });

    // ── Misplaced-v2 repair ──────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/key-rotation/repair-v2',
        operationId: 'getMisplacedV2Status',
        summary: 'How many rows are encrypted under the wrong KIND of key?',
        description:
            'Read-only. Counts `v2:` values (tenant-DEK ciphertext) on models that should '
            + 'only ever use the global KEK.\n\n'
            + 'This is NOT a rotation question and does not block one: those rows stay '
            + 'decryptable, because the rotation re-wraps the tenant DEK they depend on. '
            + 'Hence a separate verdict field, `repairComplete`, and no '
            + '`previousKeyRetirable` here at all.',
        tags: TAGS,
        security: PLATFORM_KEY,
        success: {
            status: 200,
            description: 'The outstanding count.',
            schema: z.object({
                misplacedV2: z.number().int(),
                repairComplete: z.boolean().openapi({
                    description:
                        'Named for the decision: `true` means every global-KEK model\'s '
                        + 'ciphertext is on the global KEK, so no reader holds a row it cannot '
                        + 'decrypt.',
                }),
            }),
        },
        extraResponses: { ...GATE_REFUSALS },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/key-rotation/repair-v2',
        operationId: 'repairMisplacedV2',
        summary: 'Move misplaced `v2:` ciphertext back onto the global KEK',
        description:
            'Its own path rather than a flag on the rotation sweep, because it fixes rows '
            + 'whose KEY CHOICE was wrong — not part of a rotation, and it must not happen '
            + 'as a side effect of one: a routine rotation silently rewriting rows for an '
            + 'unrelated reason would be a surprise in the worst place.\n\n'
            + 'Idempotent — a value already `v1:` is not selected at all, so a second call '
            + 'reports zero repaired.\n\n'
            + 'Appends `KEY_ROTATION_V2_REPAIRED` to the platform audit chain AFTER the '
            + 'pass, with the totals: an entry claiming a repair that then failed is worse '
            + 'than no entry. The actor recorded is a KEY GENERATION, not a person.',
        tags: TAGS,
        security: PLATFORM_KEY,
        success: {
            status: 200,
            description: 'What was repaired, and what is left.',
            schema: z.object({
                perColumn: z.array(z.unknown()),
                totalFound: z.number().int(),
                totalRepaired: z.number().int(),
                totalErrors: z.number().int(),
                misplacedV2: z.number().int().openapi({
                    description: 'Re-counted AFTER the pass, not predicted from it.',
                }),
                repairComplete: z.boolean(),
            }),
        },
        extraResponses: { ...GATE_REFUSALS },
    });

    // ── Lookup-hash rehash ───────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/lookup-rehash',
        operationId: 'getLookupRehashStatus',
        summary: 'May `LOOKUP_HMAC_KEY_PREVIOUS` be removed yet?',
        description:
            'The lookup-key counterpart of the KEK status, and deliberately the same '
            + 'SHAPE so the runbook reads the same way — but a DIFFERENT KEY. Rotating the '
            + 'master KEK moves ciphertext and leaves hashes alone; this moves hashes and '
            + 'leaves ciphertext alone.\n\n'
            + '**Read `lookupKeyPinned` first: it changes what every number below means.** '
            + 'With no pinned lookup key the hashes derive from the KEK and nothing can be '
            + 'stale, so `stale: 0` says "not applicable" rather than "finished".\n\n'
            + 'The verdict is false while anything is stale OR undecryptable — the second '
            + 'term cannot be dropped.',
        tags: TAGS,
        security: PLATFORM_KEY,
        success: {
            status: 200,
            description: 'Stale counts and the verdict.',
            schema: z.object({
                lookupKeyPinned: z.boolean().openapi({
                    description:
                        '`false` means no dedicated lookup key is configured, and every count '
                        + 'below is "not applicable" rather than complete.',
                }),
                total: z.number().int(),
                stale: z.number().int(),
                perColumn: z.array(z.unknown()),
                previousKeyRetirable: z.boolean().openapi({
                    description:
                        'For `LOOKUP_HMAC_KEY_PREVIOUS`, not the data-encryption key. False '
                        + 'while anything is stale or undecryptable.',
                }),
                undecryptable: z.number().int().openapi({
                    description:
                        'Values that could not be read under either key, so their hash cannot '
                        + 'be recomputed. Blocks the verdict.',
                }),
            }),
        },
        extraResponses: { ...GATE_REFUSALS },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/lookup-rehash',
        operationId: 'sweepLookupRehash',
        summary: 'Run one lookup-hash rehash pass',
        description:
            'Same loop as the KEK sweep: call until `stale` is 0, then remove '
            + '`LOOKUP_HMAC_KEY_PREVIOUS`. Idempotent — a row already current is skipped.\n\n'
            + '**`collisions` is never a retry.** Each entry is a row whose rehash hit the '
            + 'unique constraint, which means TWO rows claim one address — the '
            + 'duplicate-user defect this sweep exists alongside — and needs a human.\n\n'
            + 'Appends `LOOKUP_HASH_REHASHED` to the platform audit chain after the pass. '
            + 'A failure to write that entry is logged and does NOT fail the pass: the '
            + 'rehash has already happened, and refusing it afterwards would be worse.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: z
            .object({
                batchSize: z.number().int().min(1).max(5000).optional().openapi({
                    description: 'Rows per pass. Note the cap is 5000 here and 2000 on the KEK sweep.',
                }),
            })
            .openapi('LookupRehashRequest'),
        success: {
            status: 200,
            description: 'What this pass did, and what is left.',
            schema: z.object({
                perColumn: z.array(z.unknown()),
                totalScanned: z.number().int(),
                totalRehashed: z.number().int(),
                totalAlreadyCurrent: z.number().int(),
                totalErrors: z.number().int(),
                collisions: z.array(z.unknown()).openapi({
                    description:
                        'Row ids whose rehash collided. Each needs a human — two rows claim '
                        + 'one address. Never retry these.',
                }),
                stale: z.number().int(),
                undecryptable: z.number().int(),
                previousKeyRetirable: z.boolean(),
            }),
        },
        extraResponses: {
            400: { description: 'A malformed body or an out-of-range `batchSize`.' },
            ...GATE_REFUSALS,
        },
    });

    // ── Feature flags ────────────────────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/feature-flags',
        operationId: 'listPlatformFeatureFlags',
        summary: 'The raw flag table',
        description:
            'The RAW rows, never a resolved per-caller view: an operator opens this to see '
            + 'that a flag is enabled-but-cohort-gated, which `/api/auth/me` deliberately '
            + 'collapses to one boolean.\n\n'
            + '**`forcedOff` rides along because it overrides every row.** Without it the '
            + 'console would show `enabled: true` while every client sees the flag off, and '
            + 'nothing on this screen would say why. The rows are NOT rewritten to false — '
            + 'that would misreport what flipping the switch back does.\n\n'
            + 'Platform-key gated rather than tenant-permission gated because `FeatureFlag` '
            + 'has no `tenantId`: `admin.manage` would let any one farm\'s administrator '
            + 'launch a feature for every other.',
        tags: TAGS,
        security: PLATFORM_KEY,
        success: {
            status: 200,
            description: 'Every flag row, plus the global kill switch.',
            schema: z.object({
                flags: z.array(z.unknown()),
                forcedOff: z.boolean().openapi({
                    description:
                        '`FEATURE_FLAGS_FORCE_OFF` — overrides every row. Deliberately not '
                        + 'reachable from the API: an endpoint that could clear it is one that '
                        + 'can be compromised into clearing it, and the switch exists for when '
                        + 'the application is the thing going wrong.',
                }),
            }),
        },
        extraResponses: { ...GATE_REFUSALS },
    });

    op(registry, {
        method: 'put',
        path: '/api/admin/feature-flags',
        operationId: 'upsertPlatformFeatureFlag',
        summary: 'Create or update a flag',
        description:
            'An upsert keyed on `key`. **`cohorts` NARROWS** — a non-empty array with '
            + '`enabled: true` exposes the surface to those members only, and reading it as '
            + 'OR would expose it to the whole deployment.\n\n'
            + 'A flag naming a cohort with zero members reads as a live rollout and is off '
            + 'for everybody, so check the sizes on the cohorts path.\n\n'
            + '`updatedByUserId` is left NULL: the credential is an API key, so there is no '
            + 'user in scope, and accepting an actor id from the body would put a '
            + 'caller-supplied name in an attribution field — worse than an absent one.\n\n'
            + 'The key grammar is shared with the session-gated door on the same table, '
            + 'deliberately: a key settable in one console and refused by the other is a '
            + 'flag an operator can half-configure.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: UpsertFlagBody,
        success: {
            status: 200,
            description: 'The stored row, and the global kill switch.',
            schema: z.object({ flag: z.unknown(), forcedOff: z.boolean() }),
        },
        extraResponses: {
            400: {
                description:
                    'A key outside the shared grammar, or a malformed body. Raw '
                    + '`{ "error": "invalid_request" }`.',
            },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/admin/feature-flags/cohorts',
        operationId: 'listFlagCohorts',
        summary: 'Cohort sizes, or one cohort\'s members',
        description:
            '**Two different response shapes on one 200, selected by whether `cohort` is '
            + 'present.** Omit it for every cohort\'s SIZE; supply it for that cohort\'s '
            + 'members.\n\n'
            + 'Sizes rather than members by default because a flag naming an empty cohort '
            + 'reads as a live rollout while being off for everyone — the size is the '
            + 'number that tells an operator that.\n\n'
            + 'Membership is by `userId`, never email: resolving an address would add '
            + 'another `hashForLookup` call site to the derivation the lookup rehash above '
            + 'is busy re-keying.',
        tags: TAGS,
        security: PLATFORM_KEY,
        query: z.object({
            cohort: z.string().max(64).optional().openapi({
                description:
                    'Omit for sizes; supply for members. An invalid key is a 400 rather than '
                    + 'an empty cohort.',
            }),
        }),
        success: {
            status: 200,
            description:
                'Sizes when `cohort` is omitted, members when it is supplied — see the '
                + 'description.',
            schema: z.union([
                z.object({ cohorts: z.array(z.unknown()) }),
                z.object({
                    cohort: z.string(),
                    members: z.array(z.unknown()),
                    truncated: z.boolean().openapi({
                        description:
                            'The member list is bounded. `true` means there are more than were '
                            + 'returned — it is not a complete roster.',
                    }),
                }),
            ]),
        },
        extraResponses: {
            400: { description: 'A `cohort` outside the shared key grammar.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/feature-flags/cohorts',
        operationId: 'addFlagCohortMember',
        summary: 'Add a member to a cohort',
        description:
            'By `userId`. The cohort key grammar is shared with the flag write, so a name '
            + 'settable on a flag but not creatable here — or the reverse — cannot happen; '
            + 'that would be a rollout an operator can half-configure.\n\n'
            + 'Cohort membership is deliberately NOT cached, unlike the flag table (30s): '
            + 'membership is per-user, and a stale membership is a wrong answer about one '
            + 'person rather than bounded staleness about the deployment. So this takes '
            + 'effect immediately and invalidates nothing.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: z
            .object({ cohort: z.string().max(64), userId: z.string().max(64) })
            .openapi('FlagCohortMemberRequest'),
        success: {
            status: 200,
            description: 'Added.',
            schema: z.object({
                cohort: z.string(),
                added: z.boolean().openapi({
                    description: '`false` when the member was already in the cohort.',
                }),
            }),
        },
        extraResponses: {
            400: { description: 'A malformed body or an invalid cohort key.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'delete',
        path: '/api/admin/feature-flags/cohorts',
        operationId: 'removeFlagCohortMember',
        summary: 'Remove a member from a cohort',
        description:
            'Both identifiers arrive as QUERY parameters here, while the POST beside it '
            + 'takes them in a body. Takes effect immediately — cohort membership is not '
            + 'cached.',
        tags: TAGS,
        security: PLATFORM_KEY,
        query: z.object({
            cohort: z.string().max(64).openapi({ description: 'Required.' }),
            userId: z.string().max(64).openapi({ description: 'Required.' }),
        }),
        success: {
            status: 200,
            description: 'Removed.',
            schema: z.object({
                cohort: z.string(),
                removed: z.boolean().openapi({
                    description: '`false` when the member was not in the cohort.',
                }),
            }),
        },
        extraResponses: {
            400: { description: 'A missing or invalid `cohort` / `userId`.' },
            ...GATE_REFUSALS,
        },
    });

    // ── Tenancy ──────────────────────────────────────────────────────

    op(registry, {
        method: 'post',
        path: '/api/admin/tenants',
        operationId: 'createTenantAsPlatformAdmin',
        summary: 'Create a farm programmatically',
        description:
            'No user session is required or expected. Atomically creates the farm with its '
            + 'encrypted DEK, an OWNER membership for `ownerEmail`, and the onboarding '
            + 'row — so the result is a usable tenancy rather than three steps a caller has '
            + 'to sequence.\n\n'
            + 'Rate limited at 5 per hour, which is the real bound on this endpoint: it '
            + 'mints tenancies, and a platform key that leaked could otherwise create them '
            + 'without limit.\n\n'
            + 'Deliberately NOT behind `requirePermission` — there is no user to resolve a '
            + 'permission for — and it is recorded as such in the permission-coverage '
            + 'guardrail rather than silently skipped.',
        tags: TAGS,
        security: PLATFORM_KEY,
        body: z
            .object({
                name: z.string().min(1).max(200),
                slug: z.string().min(2).max(80).openapi({
                    description:
                        'Lowercase alphanumeric and hyphens. The namespace is GLOBAL, so a '
                        + 'collision is a collision with another organisation\'s farm.',
                }),
                ownerEmail: z.string().email().openapi({
                    description:
                        'Becomes the OWNER. A placeholder user is created if no account '
                        + 'matches, so the membership is waiting when they first sign in.',
                }),
            })
            .openapi('PlatformCreateTenantRequest'),
        success: {
            status: 201,
            description: 'The farm, and the id of the user who owns it.',
            schema: z.object({
                tenant: z.object({ id: z.string(), slug: z.string(), name: z.string() }),
                ownerUserId: z.string(),
            }),
        },
        extraResponses: {
            429: { description: 'Over 5 tenant creations per hour.' },
            ...GATE_REFUSALS,
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/admin/tenants/{slug}/transfer-ownership',
        operationId: 'transferTenantOwnershipAsPlatformAdmin',
        summary: 'Move a farm\'s OWNER to another person',
        description:
            '**Promotes the new owner BEFORE demoting the old one**, which is not an '
            + 'ordering preference: a database trigger raises on any change that would '
            + 'leave a farm with no active OWNER, so the other order fails outright. The '
            + 'trigger is satisfied throughout.\n\n'
            + '`currentOwnerUserId` is supplied rather than looked up, so the caller states '
            + 'which owner they believe they are replacing — a farm may have several, and '
            + 'demoting the wrong one is not something to infer.',
        tags: TAGS,
        security: PLATFORM_KEY,
        params: z.object({
            slug: z.string().openapi({
                description:
                    'The farm. Resolved inside the usecase, so the route layer never touches '
                    + 'the database directly.',
            }),
        }),
        body: z
            .object({
                currentOwnerUserId: z.string().min(1),
                newOwnerEmail: z.string().email(),
            })
            .openapi('TransferTenantOwnershipRequest'),
        success: {
            status: 200,
            description: 'Both ends of the transfer.',
            schema: z.object({ fromOwnerId: z.string(), toOwnerId: z.string() }),
        },
        extraResponses: { ...GATE_REFUSALS },
    });

    // ── Diagnostics: the odd one out ─────────────────────────────────

    op(registry, {
        method: 'get',
        path: '/api/admin/diagnostics',
        operationId: 'getAdminDiagnostics',
        summary: 'Process and configuration status',
        description:
            '**The only path under `/api/admin/` that is NOT platform-key gated**, and the '
            + 'only one that is Edge-PRIVATE. It takes a SESSION and requires `canAdmin`, '
            + 'which resolves from the tenant Role — so any farm\'s administrator can read '
            + 'process-level data about the deployment. Nothing here is a secret (no DSNs, '
            + 'no values, no connection strings), but the gate is narrower than the data\'s '
            + 'scope; the other platform consoles pair `admin.manage` with '
            + '`assertPlatformSupport` for exactly this reason.\n\n'
            + '**`service.name` is NOT a reliable identity, and in production it names the '
            + 'WRONG PRODUCT (#3354).** It reads `OTEL_SERVICE_NAME` and falls back to the '
            + 'literal `inflect-compliance` — the sibling product — and that variable is '
            + 'measured ABSENT on the production VM and set nowhere in `deploy/`. Use the '
            + '`service` field on `/api/readyz`, `/api/livez` or `/api/health`, which emit '
            + '`SERVICE_ID` as a literal precisely because deriving identity from the '
            + 'package name or this variable matches the sibling exactly.\n\n'
            + '**`version` is `0.0.0` in production for the same class of reason (#3354)**: '
            + 'it reads `npm_package_version`, which is only set when the process is started '
            + 'through an npm script. `BUILD_SHA` is present and is what the probes report.\n\n'
            + '`otelEnabled` reads an environment variable while `otelInitialized` reads '
            + 'the runtime, so the two can disagree — the pair is more informative than '
            + 'either alone, and neither is a readiness signal.',
        tags: TAGS,
        success: {
            status: 200,
            description: 'Service, observability and runtime status.',
            schema: z
                .object({
                    service: z.object({
                        name: z.string().openapi({
                            description:
                                '**Not trustworthy — reports `inflect-compliance` in production '
                                + '(#3354).** Read `service` on a probe endpoint instead.',
                        }),
                        version: z.string().openapi({
                            description: '`0.0.0` in production (#3354); `BUILD_SHA` is the real one.',
                        }),
                        environment: z.string(),
                        startedAt: z.string().datetime(),
                        uptimeSeconds: z.number().int(),
                    }),
                    observability: z.object({
                        otelEnabled: z.boolean().openapi({
                            description: 'The env var. Can disagree with `otelInitialized`.',
                        }),
                        otelInitialized: z.boolean().openapi({
                            description: 'The runtime. This is the one that says whether it RAN.',
                        }),
                        sentryConfigured: z.boolean().openapi({
                            description: 'Whether a DSN is present. The DSN itself is never returned.',
                        }),
                        sentryInitialized: z.boolean(),
                        logLevel: z.string(),
                    }),
                    runtime: z.object({
                        nodeVersion: z.string(),
                        platform: z.string(),
                        memoryUsageMB: z.number().int(),
                    }),
                })
                .openapi('AdminDiagnostics'),
        },
        extraResponses: {
            403: {
                description:
                    '`canAdmin` is required. Note this is a TENANT role check, not a platform '
                    + 'one — unlike every sibling path here.',
            },
        },
    });
}
