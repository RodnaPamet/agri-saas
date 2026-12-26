/**
 * Guard: a new refusal code ships with its Bulgarian entry (#1677, #1918).
 *
 * ## The decision #1677 left open has in fact been taken
 *
 * #1677 names three ways out and says none was chosen. Option 3 — "resolve
 * `message` server-side from the request locale" — is what shipped:
 * `localizeErrorPayload` looks up `errors.<CODE>` and REPLACES
 * `error.message`, so an entried code reads in the caller's language on both
 * clients and needs nothing from either.
 *
 * That settles the convention question #1677 asks. `coded*()`'s English
 * second argument is not displayed copy for an entried code — it is the
 * FALLBACK for an unentried one, and the English prose is right for that job.
 *
 * What #1677 is left asking is the thing nothing enforced: the entry has to
 * exist. A code without one falls through to English, and
 * `src/lib/api-client.ts` prints `error.message` at 142 web call sites with
 * no language test, so the fallback is what a Bulgarian farmer reads.
 *
 * ## Why a ratchet and not a rule
 *
 * 81 codes have no entry today. A guard demanding all 81 at once would be
 * reverted, so they are grandfathered BY NAME below and the list may only
 * shrink. What the guard actually stops is the 82nd — which is the thing that
 * made this a backlog of 124 rather than a handful.
 *
 * The two lists are separate on purpose. `BACKLOG` is "not yet";
 * `DELIBERATELY_UNENTRIED` is "never", each with the reason attached. A
 * single list would let a decision rot into a to-do item, and that
 * distinction is the one this repo keeps having to rediscover.
 *
 * ## The lists must be EXACT, and that churn is the point
 *
 * Their union must equal the live unentried set — not contain it. A stale
 * name is how a cap accumulates slack until it stops meaning anything, so a
 * batch that adds entries MUST delete those names here, and the diff is then
 * the record of progress. An entry for a code nothing throws fails too:
 * `THREAD_CLOSED` was nominated for translation from a spec sentence that
 * documents its REMOVAL.
 */
import { cataloguePath, readCatalogue } from '../helpers/catalogue';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { relative } from 'node:path';

import { UNTRANSLATED_REFUSAL_CODES } from '@/lib/openapi/paths/helpers';
import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

/**
 * Codes that must NEVER get an entry, with the reason.
 *
 * An entry REPLACES `message` for every site of that code, in every locale,
 * so a code whose wording is composed per-site cannot have one.
 */
const DELIBERATELY_UNENTRIED: ReadonlyArray<[code: string, why: string]> = [
    [
        'BLOCK_SELLER_ONLY',
        'P5.7 vocabulary in another session\'s lane, so not mine to word. Asserted as absent in ' +
            '`refusal-codes-read-in-bulgarian`, which is the case that caught batch 13 adding it.',
    ],
    [
        'THREAD_BLOCKED',
        'Same lane as BLOCK_SELLER_ONLY, AND its sentence already exists in this catalogue as ' +
            '`exchange.messaging.blockedForYou` («Този продавач не приема съобщения от Вас.»). An ' +
            'entry here would be a SECOND Bulgarian wording for one refusal — the #1966 defect. ' +
            'Batch 13 wrote one that differed only in «вас» vs «Вас», which is the subtlest possible ' +
            'version of that mistake.',
    ],
];

/**
 * Codes with no server sentence because the CLIENT composes one (#3395).
 *
 * Distinct from `DELIBERATELY_UNENTRIED`, and the distinction is a contract
 * one rather than taste. That list is published as `UNTRANSLATED_REFUSAL_CODES`
 * in the shared **403** description — a claim to every API consumer that
 * `message` is safe to render except for these. None of the codes below is a
 * 403: they are 413, 422 and job-failure stamps, so naming them there would
 * put a sentence about them into ~476 responses they can never appear in.
 *
 * What they have in common is the design `SpatialLimitError`'s own docblock
 * states: the facts travel STRUCTURALLY — the size, the cap, the format, the
 * vertex count — and the client composes its sentence from them. An `errors.`
 * entry REPLACES `message` for every site of a code in every locale, so adding
 * one here would override the sentence agrent-ios is already building
 * correctly from `params`, and would interpolate RAW INTEGER BYTES into the web
 * one («5242880 байта»), because #1447 deliberately keeps formatted strings out
 * of `params` — Bulgarian writes «7,2 MB» and a client cannot un-format an
 * English decimal point.
 *
 * Most of them never reach the error envelope at all. The job codes arrive as
 * `failedCode` + `failedParams` on a status poll, which `localizeErrorPayload`
 * never sees, so an entry would be dead for those regardless.
 *
 * #3318 is the web client's half: the import modal still shows the English
 * `failedReason`, and the fix there is its own strings under
 * `ag.map.spatialImport`, filled from `failedParams` and formatted in the
 * reader's locale. That is a CLIENT change; this list records why the server
 * does not pre-empt it.
 */
const CLIENT_COMPOSED_CODES: ReadonlyArray<[code: string, why: string]> = [
    [
        'SPATIAL_UPLOAD_TOO_LARGE',
        'Carries sizeBytes / limitBytes / format as raw integers so the client formats them in '
            + 'its own locale (#1447). A server sentence would hand every client an English '
            + 'decimal point it cannot un-format.',
    ],
    [
        'SPATIAL_ARCHIVE_UNPACKS_TOO_LARGE',
        'Same shape as its sibling above — unpackedBytes / limitBytes as raw integers (#3317). '
            + 'The two are separate codes precisely so a client can say different things, which '
            + 'one shared server sentence would undo.',
    ],
    [
        'SPATIAL_TOO_MANY_PARCELS',
        'Carries count / limit. The client says «над 10 000 парцела» with its own number '
            + 'grouping; the English message is the fallback for a client that does not know '
            + 'the code.',
    ],
    [
        'SPATIAL_PARCEL_TOO_COMPLEX',
        'Carries vertices / limit, and deliberately NOT the parcel NAME — that is '
            + 'operator-supplied content from inside the uploaded file, which params must stay '
            + 'free of. So the sentence has to be composed where the name is available.',
    ],
    [
        'SPATIAL_IMPORT_TOO_COMPLEX',
        'Carries vertices / limit across the whole import. Same composition as its two '
            + 'siblings, and one server sentence for all three would lose which bound was hit.',
    ],
    [
        'SPATIAL_FILE_UNREADABLE',
        'Carries params.format (geojson / kml / shapefile) and the remedy differs by format — '
            + 're-export as WGS84, or supply a .prj. A single server sentence cannot give the '
            + 'right instruction for all three.',
    ],
    [
        'SPATIAL_KMZ_NO_KML',
        'A job-failure stamp read off a status poll as failedCode, which localizeErrorPayload '
            + 'never sees, so an entry would be dead code. #3318 owns the modal string.',
    ],
    [
        'SPATIAL_NO_POLYGONS',
        'Carries params.skipped, and the sentence turns on whether it is zero — an empty layer '
            + 'versus a file of points and lines are different problems with different fixes.',
    ],
    [
        'SPATIAL_COORDINATES_OUT_OF_RANGE',
        'A job-failure stamp. The remedy names a projection (КС2005 / EPSG:7801, or UTM 35N) '
            + 'and is composed client-side beside the file picker that caused it.',
    ],
    [
        'SPATIAL_FILE_TOO_COMPLEX',
        'A job-failure stamp read off a poll, like its sibling below. The import modal has its '
            + 'own sentence for it.',
    ],
    [
        'SPATIAL_PARSE_TIMEOUT',
        'A job-failure stamp carrying params.seconds, read off a poll rather than returned by a '
            + 'route, so localizeErrorPayload is never in the path.',
    ],
    [
        'SPATIAL_GEOMETRY_UNPARSEABLE',
        'A job-failure stamp from the PostGIS write stage, read off a poll. Not an envelope '
            + 'code, so an entry could never be reached.',
    ],
    [
        'SPATIAL_IMPORT_LEAVES_OUT',
        'A question and not a failure, stamped on the job and read off a poll. Its sentence is composed by '
            + 'the import form, which puts the button to go on beside it.',
    ],
    [
        'SPATIAL_GEOMETRY_INVALID',
        'A job-failure stamp from the topology check, read off a poll. Same unreachability as '
            + 'its sibling above.',
    ],
    [
        'SPATIAL_SOURCE_CRS_UNRESOLVED',
        'A job-failure stamp: the projected-candidate probe could not pick a CRS. Read off a '
            + 'poll, and the remedy is a re-export the modal explains.',
    ],
    [
        'SPATIAL_IMPORT_INTERNAL',
        'A job-failure stamp for a server fault. It exists so the poll carries a code rather '
            + 'than null, and the client says its own "something went wrong" — a translated '
            + 'server sentence would imply the farmer can act on it.',
    ],
    [
        'CADASTRE_GEOMETRY_UNPARSEABLE',
        'The cadastre import\'s own job-failure stamp, read off getCadastreImportJob rather '
            + 'than returned by a route. Never passes through localizeErrorPayload.',
    ],
    [
        'CADASTRE_GEOMETRY_INVALID',
        'Same path as its sibling: a stamp on a job the client polls, not an envelope code, so '
            + 'an entry would be unreachable.',
    ],
    [
        'CADASTRE_SOURCE_CRS_UNRESOLVED',
        'A job-failure stamp. The archive came from КАИС rather than from the operator, so the '
            + 'sentence is about OUR import and is composed where that context exists.',
    ],
    [
        'CADASTRE_NOT_CONFIGURED',
        'A statement about the DEPLOYMENT, not about the farmer\'s request — no КАИС OpenData '
            + 'endpoint is configured. The client says so in its own words or hides the feature.',
    ],
    [
        'CADASTRE_IMPORT_INTERNAL',
        'A job-failure stamp for a server fault, same reasoning as SPATIAL_IMPORT_INTERNAL: it '
            + 'exists so the poll is not null, and the remedy is not the farmer\'s.',
    ],
];

/**
 * Codes whose `message` can never reach a client, so an entry would be dead
 * (#3395).
 *
 * `DomainError` sets `expose = status < 500`, and `toApiError` replaces the
 * message of an unexposed error with a flat "An error occurred". So a
 * catalogue entry for either of these would be written, translated, reviewed
 * and never rendered.
 *
 * Their three exposed siblings — `STALE_DATA` (409), `DEPRECATED_RESOURCE`
 * (410) and `TENANT_ISOLATION_VIOLATION` (403) — got real entries in this same
 * change instead, because they DO reach a reader and were reaching them in
 * English. That is the ordinary rule; this list is the exception to it.
 */
const NEVER_EXPOSED_CODES: ReadonlyArray<[code: string, why: string]> = [
    [
        'CONFIGURATION_ERROR',
        'A 500, so `expose` is false and `toApiError` substitutes "An error occurred" for the '
            + 'message. An entry would be unreachable by construction, not merely unused.',
    ],
    [
        'EXTERNAL_SERVICE_ERROR',
        'A 502, so the same substitution applies. The message names an upstream service and is '
            + 'for the log, which is not translated.',
    ],
];

/**
 * Codes with no entry yet.
 *
 * **EMPTY as of batch 13, and it stays empty.** Every code thrown in `src/`
 * now has a Bulgarian entry except those in `DELIBERATELY_UNENTRIED`, each of
 * which carries the reason an entry would make things worse.
 *
 * That sentence said "the three" while the list held two (corrected
 * 2026-12-04, #3351). No count is written here now, for #3326's reason: a
 * hand-written number beside a hand-written list is free to drift, and the
 * list is one line below.
 *
 * This held 124 names when #1918 opened and is now an assertion rather than a
 * list. The difference matters: while it had names, a new code shipped without
 * an entry could be "fixed" by adding a line here, and that is no longer
 * available. A new code either ships with its entry, or earns a documented
 * place in `DELIBERATELY_UNENTRIED` — which takes a reason, not a name, and
 * has its own minimum-length assertion.
 *
 * Emptiness is checked separately below, because the `no NEW code lacks an
 * entry` test is satisfied by a code AND its backlog line arriving together.
 */
const BACKLOG: ReadonlyArray<string> = [
];

/**
 * Every `coded*('CODE'` in `src/`, comments blanked, spec prose excluded.
 *
 * Through `collectSourceFiles` rather than a hand-rolled walk, because
 * `file-collection-is-not-silently-empty` is right about the failure it
 * prevents: a hand-rolled collector can be gutted to return `[]` with every
 * assertion built on it still green — measured at 81% of the guards an
 * automated sweep could audit. The `floor` is what makes "found nothing"
 * different from "nothing is wrong", and this guard's whole value is its
 * denominator.
 */
/**
 * Call sites where the CODE is not a literal, each declaring what it can throw
 * (#2008).
 *
 * This list is the fix for the hole that made this guard lie. It read only a
 * literal FIRST argument:
 *
 *     /coded[A-Za-z]*\s*\(\s*'([A-Z][A-Z0-9_]{3,})'/
 *
 * Measured across `src/`: 395 calls match that, and a handful do not. The ones
 * that did not were invisible, so **ten codes were thrown with neither an entry
 * nor a BACKLOG line and this guard said nothing**. Four of them —
 * `FARM_HANDLE_*` — have Bulgarian on the PHONE and not on the web, so the same
 * refusal for the same action read Bulgarian or English depending on the client.
 *
 * Two of the forms are now read automatically rather than declared: a ternary
 * between two literals, and `codedClientError(status, code, …)` where the code
 * is the SECOND argument. What remains here is what no parser should chase — a
 * variable or a function call.
 *
 * The list is asserted EXACT. A new opaque call site fails until someone names
 * its codes, which is the property the old regex lacked: it could not tell
 * "no dynamic sites" from "dynamic sites I cannot see".
 */
const DYNAMIC_CODE_SITES: ReadonlyArray<
    readonly [file: string, expr: string, codes: readonly string[]]
> = [
    [
        'src/app-layer/usecases/task.ts',
        'transitionErrorCode(transitionErr)',
        ['ILLEGAL_TRANSITION', 'TASK_STATUS_UNCHANGED', 'UNKNOWN_TASK_STATUS'],
    ],
    [
        'src/app-layer/usecases/contract.ts',
        'contractTransitionErrorCode(transitionErr)',
        [
            'CONTRACT_ILLEGAL_STATUS_TRANSITION',
            'CONTRACT_STORED_STATUS_UNKNOWN',
            'CONTRACT_TARGET_STATUS_UNKNOWN',
        ],
    ],
    [
        'src/app-layer/usecases/public-farm-profile.ts',
        'verdict.code',
        // Exactly the keys of HANDLE_REFUSAL_MESSAGES, which is what
        // `checkHandleShape` can refuse with.
        [
            'FARM_HANDLE_RESERVED',
            'FARM_HANDLE_TOO_LONG',
            'FARM_HANDLE_TOO_SHORT',
            'FARM_HANDLE_UNUSABLE',
        ],
    ],
    [
        // A PASS-THROUGH: it re-throws another error's own code, so it
        // introduces none of its own. Declared with an empty list rather than
        // omitted, because omitting it would be indistinguishable from not
        // having noticed it.
        'src/app/api/t/[tenantSlug]/locations/[id]/spatial-import/route.ts',
        'err.statusCode',
        [],
    ],
];

/** The balanced `(...)` following `start`, without the outer parentheses. */
function callArgs(code: string, start: number): string {
    const open = code.indexOf('(', start);
    if (open === -1) return '';
    let depth = 0;
    for (let i = open; i < code.length; i++) {
        if (code[i] === '(') depth++;
        else if (code[i] === ')') {
            depth--;
            if (depth === 0) return code.slice(open + 1, i);
        }
    }
    return code.slice(open + 1);
}

/** The first `n` top-level, comma-separated arguments. */
function topLevelArgs(args: string, n: number): string[] {
    const out: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let cur = '';
    for (const ch of args) {
        if (quote) {
            cur += ch;
            if (ch === quote) quote = null;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === '(' || ch === '[' || ch === '{') depth++;
        else if (ch === ')' || ch === ']' || ch === '}') depth--;
        else if (ch === ',' && depth === 0) {
            out.push(cur.trim());
            cur = '';
            if (out.length === n) return out;
            continue;
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

interface ThrownScan {
    codes: Map<string, Set<string>>;
    /** Opaque sites as `file\u0000expr`, for the EXACT comparison below. */
    opaque: string[];
    literalCalls: number;
}

/**
 * Where each coded error class keeps its code argument — DERIVED from the
 * constructor signature, never written down (#3395).
 *
 * A hand-written index is a number that can be wrong with nothing to catch it,
 * and that is not hypothetical: the first draft of this put `ValidationError`
 * and `ConflictError` at 2 from reading their signatures, and a mutation that
 * changed both to 1 left all thirteen tests green — because nothing in the
 * tree constructs either with a code LITERAL, so the real population could not
 * exercise the number. Deriving it removes the liability instead of testing
 * around it.
 *
 * Two of them genuinely do differ — `ValidationError(message, details?, code,
 * params?)` and `ConflictError` likewise — so a detector reading the second
 * argument everywhere would read `details` as a refusal code, which is #1965's
 * defect in a new place. Three more take no code at all
 * (`UnauthorizedError`, `RateLimitedError`, `InternalError`) and drop out on
 * their own rather than needing an exclusion.
 *
 * `DomainError` spells the parameter `domainCode`, so both names are accepted.
 *
 * The CLASS list is still an enumeration, because `new SomethingError(` cannot
 * be told from any other constructor by shape, and a pattern loose enough to
 * catch them all would read an ALLCAPS argument of any constructor as a code.
 * Every name is asserted to RESOLVE below: a draft of a list like this on
 * #2644 guessed five names and four did not exist, each silently inert and
 * indistinguishable from a covered case.
 */
const CODED_CLASS_SOURCES = [
    'src/lib/errors/types.ts',
    'src/lib/errors/coded-failure.ts',
    'src/lib/spatial/limits.ts',
] as const;

function codeArgIndexOf(className: string): number | null {
    for (const rel of CODED_CLASS_SOURCES) {
        const src = readFileSync(join(REPO_ROOT, rel), 'utf8');
        // `[^{]*` and not `extends \\w+ `: `CodedFailureError` is declared
        // `extends Error implements CodedFailure {`, which the tighter form
        // missed — and a class that fails to resolve drops its codes OUT of
        // the population silently, which is the failure direction that matters.
        const cls = new RegExp(`class ${className}\\b[^{]*\\{`).exec(src);
        if (!cls) continue;
        const ctor = /constructor\(/.exec(src.slice(cls.index));
        if (!ctor) continue;
        const args = callArgs(src.slice(cls.index), ctor.index);
        // Comments stripped, so a docblock naming `code` inside the parameter
        // list — `SpatialLimitError` has a long one — cannot be read as a
        // parameter. Without this its index comes back 0, the message slot.
        const params = topLevelArgs(blankNonCode(args), 12).map((pz) =>
            pz
                .trim()
                .split(':')[0]
                .split('=')[0]
                // Parameter-property modifiers: `CodedFailureError` declares
                // `readonly code: string`, so without this the name comes back
                // as "readonly code", the class resolves to null, and its
                // three codes silently leave the population — which is how the
                // first run of this derivation lost SPATIAL_IMPORT_INTERNAL,
                // CADASTRE_IMPORT_INTERNAL and CADASTRE_NOT_CONFIGURED.
                .replace(/\b(?:readonly|public|private|protected)\b/g, '')
                .trim(),
        );
        const at = params.findIndex((pz) => pz === 'code' || pz === 'domainCode');
        if (at >= 0) return at;
        return null;
    }
    return null;
}

/** Classes whose constructor takes a code, with the derived position. */
const CODED_CLASS_CODE_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
    [
        'SpatialLimitError',
        'CodedFailureError',
        'DomainError',
        'NotFoundError',
        'ForbiddenError',
        'UnsupportedMediaTypeError',
        'GoneError',
        'ValidationError',
        'ConflictError',
    ]
        .map((c) => [c, codeArgIndexOf(c)] as const)
        .filter((e): e is readonly [string, number] => e[1] !== null),
);

const CODED_CLASS_CALL = new RegExp(
    `\\bnew (${Object.keys(CODED_CLASS_CODE_INDEX).join('|')})\\s*\\(`,
    'g',
);

function thrownCodes(): ThrownScan {
    const found = new Map<string, Set<string>>();
    const opaque: string[] = [];
    let literalCalls = 0;
    const files = collectSourceFiles({ roots: ['src'], extensions: ['.ts', '.tsx'], floor: 500 });
    for (const full of files) {
        // `src/lib/openapi/` DOCUMENTS codes in prose, including retired
        // ones. A code mentioned there is not a code anything throws.
        if (full.includes(join('src', 'lib', 'openapi'))) continue;
        const code = blankNonCode(readFileSync(full, 'utf8'));
        const rel = full.slice(REPO_ROOT.length + 1);
        for (const m of code.matchAll(/\bcoded[A-Za-z]*\s*\(/g)) {
            const args = topLevelArgs(callArgs(code, m.index), 2);
            // `codedClientError(status, code, message)` puts the code SECOND.
            // Read the second argument ONLY in that case: scanning it
            // unconditionally would read an ALLCAPS token in a MESSAGE as a
            // code, which is the very defect #1965 removed from
            // `Task is ${task.status}`.
            const isStatusFirst = /^\d{3}$/.test(args[0] ?? '');
            const codeExpr = (isStatusFirst ? args[1] : args[0]) ?? '';
            const literals = [...codeExpr.matchAll(/'([A-Z][A-Z0-9_]{3,})'/g)].map((x) => x[1]);
            if (literals.length) {
                literalCalls++;
                for (const c of literals) {
                    if (!found.has(c)) found.set(c, new Set());
                    found.get(c)!.add(rel);
                }
                continue;
            }
            opaque.push(`${rel}\u0000${codeExpr}`);
        }
        /*
         * The coded CLASSES too (#3395). The loop above matches
         * `\bcoded[A-Za-z]*\s*\(` — the factory family — and 18 codes are
         * constructed by calling a class directly instead:
         * `new SpatialLimitError(message, code, status, params)`,
         * `new CodedFailureError(message, code, params)`, and the `AppError`
         * subclasses in `src/lib/errors/types.ts` built by name.
         *
         * They were INVISIBLE, which is worse than unentried-and-listed: this
         * file's own docblock asserts "every code thrown in `src/` now has a
         * Bulgarian entry except those in DELIBERATELY_UNENTRIED", and the
         * exactness test below compares that union against a set those 18
         * were never in. So the sentence was false and the guard was green.
         *
         * Three sibling guards already read this construction site by name —
         * `import-job-failures-are-coded`, `error-codes-are-documented` and
         * `error-params-carry-no-pii` each match `new SpatialLimitError(`. The
         * shape was known; this one guard could not see it.
         *
         * The code's POSITION differs per class and is measured in
         * `CODED_CLASS_CODE_INDEX` — two of them put it third. Only that one
         * argument is read, never the message, for the #1965 reason: an
         * ALLCAPS token inside a sentence is not a code.
         */
        for (const m of code.matchAll(CODED_CLASS_CALL)) {
            /*
             * Inside the factory file, only `DomainError` is read.
             *
             * The five DOMAIN factories there construct it with a LITERAL
             * (`new DomainError(message, 'STALE_DATA', …)`) and those codes
             * exist nowhere else, so they have to be read here or not at all.
             * The GENERIC factories beside them forward their own `code`
             * parameter, whose literal appears at each factory's CALL site and
             * is already read by the loop above — reading it here instead
             * reports the bare identifier `code` as an unreadable site, which
             * is a hole that does not exist.
             *
             * Narrowed to the one class rather than skipping the file, because
             * skipping it is what an earlier draft did and it preserved the
             * blind spot this whole change is about.
             */
            if (rel === join('src', 'lib', 'errors', 'types.ts') && m[1] !== 'DomainError') {
                continue;
            }
            const at = CODED_CLASS_CODE_INDEX[m[1]];
            const args = topLevelArgs(callArgs(code, m.index), at + 1);
            const codeExpr = args[at] ?? '';
            const literals = [...codeExpr.matchAll(/'([A-Z][A-Z0-9_]{3,})'/g)].map((x) => x[1]);
            if (literals.length) {
                literalCalls++;
                for (const c of literals) {
                    if (!found.has(c)) found.set(c, new Set());
                    found.get(c)!.add(rel);
                }
                continue;
            }
            /*
             * An ABSENT second argument is not an unreadable code — it is no
             * code. Several of these classes are routinely constructed with a
             * message alone (`new ValidationError('…')`), which is how the
             * first draft of this reported seven "opaque" sites whose code
             * expression was the empty string. Declaring those would have
             * recorded a hole that does not exist.
             *
             * A COMPUTED one is the real hole the factory loop records, and it
             * goes to the same place.
             */
            if (codeExpr.trim() === '') continue;
            opaque.push(`${rel}\u0000${codeExpr}`);
        }
    }
    // Declared sites contribute their codes to the population.
    for (const [file, , codes] of DYNAMIC_CODE_SITES) {
        for (const c of codes) {
            if (!found.has(c)) found.set(c, new Set());
            found.get(c)!.add(file);
        }
    }
    return { codes: found, opaque: [...new Set(opaque)].sort(), literalCalls };
}

const bg = readCatalogue('bg') as {
    errors?: Record<string, unknown>;
};

/**
 * Where to ADD an entry, for the failure message — DERIVED, not written down.
 *
 * It said `messages/bg.json` until #1960 split the catalogue into bundles and
 * deleted that file, so the one line a developer reads when this guard fires
 * pointed at a path that no longer existed. `cataloguePath` exists for
 * exactly this ("the few tests that name the path rather than the
 * contents"), and deriving it means the next move cannot leave this stale.
 */
const BG_CATALOGUE = relative(REPO_ROOT, cataloguePath('bg'));
const ENTRIED = new Set(Object.keys(bg.errors ?? {}));
const scan = thrownCodes();
const thrown = scan.codes;
const unentried = [...thrown.keys()].filter((c) => !ENTRIED.has(c)).sort();
const excused = new Set([
    ...DELIBERATELY_UNENTRIED.map(([c]) => c),
    ...CLIENT_COMPOSED_CODES.map(([c]) => c),
    ...NEVER_EXPOSED_CODES.map(([c]) => c),
    ...BACKLOG,
]);

describe('a new refusal code ships with its Bulgarian entry (#1677)', () => {
    it('ranges over every thrown code — the denominators', () => {
        console.log(
            `[code-entry] ${thrown.size} code(s) thrown in src, ${thrown.size - unentried.length} entried, ` +
                `${unentried.length} not — ${BACKLOG.length} backlog + ${DELIBERATELY_UNENTRIED.length} deliberate` +
                ` | ${scan.literalCalls} call(s) with a readable code, ` +
                `${DYNAMIC_CODE_SITES.length} declared dynamic site(s)`,
        );
        // A floor, so a refactor that stops finding call sites fails loudly
        // instead of passing over an empty population.
        expect(thrown.size).toBeGreaterThan(150);
    });

    it('every call site whose code it cannot read is DECLARED — #2008', () => {
        // The assertion the old regex could not make. It read only a literal
        // first argument, so a code chosen by an expression was invisible and
        // "no dynamic sites" was indistinguishable from "dynamic sites I
        // cannot see". Ten codes were thrown with no entry and no BACKLOG
        // line, and nothing failed.
        //
        // EXACT, not a ceiling: a new opaque call site fails here until
        // someone names the codes it can throw, and a site that becomes
        // readable has to be deleted from the list rather than left to rot.
        // Same rule as BACKLOG and #1966's «имот» allowlist.
        const declared = DYNAMIC_CODE_SITES.map(([f, e]) => `${f}\u0000${e}`).sort();
        const pretty = (xs: readonly string[]) =>
            xs.map((x) => '  ' + x.replace('\u0000', '  ->  ')).join('\n');
        expect(pretty(scan.opaque)).toBe(pretty(declared));
    });

    it('a declared site contributes its codes to the population', () => {
        // Without this the declaration would be decorative: the point of
        // naming the codes is that they then face the entry requirement like
        // any literal one. `FARM_HANDLE_RESERVED` is the case that proves it —
        // thrown only through `verdict.code`, so before #2008 nothing asked
        // for its Bulgarian while the PHONE already had it.
        for (const [file, , codes] of DYNAMIC_CODE_SITES) {
            for (const c of codes) {
                expect(`${c} from ${file}: ${thrown.has(c)}`).toBe(`${c} from ${file}: true`);
            }
        }
        // And the pass-through declares none, so it adds nothing.
        const passthrough = DYNAMIC_CODE_SITES.find(([f]) => f.includes('spatial-import'));
        expect(passthrough?.[2]).toEqual([]);
    });

    it('a declared list is COMPLETE, derived from the helper it names', () => {
        // Without this the declaration is a wish. Mutation-proving the list
        // showed it: deleting a code from `transitionErrorCode`'s declaration
        // changed nothing, because the code already had an entry, so no
        // assertion noticed it had stopped being required.
        //
        // So the two helpers that RETURN codes are read at source and the
        // declaration must match exactly. `verdict.code` is covered the same
        // way through HANDLE_REFUSAL_MESSAGES, whose keys are what
        // `checkHandleShape` can refuse with.
        const derive = (file: string, from: string, to: string): string[] => {
            const src = readFileSync(join(REPO_ROOT, file), 'utf8');
            const start = src.indexOf(from);
            expect(`${file} contains ${from}`).toBe(`${file} contains ${from}`);
            expect(start).toBeGreaterThan(-1);
            const end = src.indexOf(to, start);
            // TWO forms, because the sources differ and the first version of
            // this check read only one: the switch helpers RETURN quoted
            // literals (`return 'ILLEGAL_TRANSITION';`) while
            // HANDLE_REFUSAL_MESSAGES uses UNQUOTED object keys
            // (`FARM_HANDLE_UNUSABLE: '…'`). Matching only quotes derived an
            // empty list for the third case and the comparison failed — which
            // is the right failure, but for the wrong reason.
            const body = src.slice(start, end === -1 ? undefined : end);
            const found = [
                ...[...body.matchAll(/'([A-Z][A-Z0-9_]{3,})'/g)].map((m) => m[1]),
                ...[...body.matchAll(/^\s*([A-Z][A-Z0-9_]{3,}):/gm)].map((m) => m[1]),
            ];
            return [...new Set(found)].sort();
        };
        const cases: ReadonlyArray<readonly [string, string, string, string]> = [
            [
                'src/app-layer/usecases/task.ts',
                'src/app-layer/domain/work-item-status.ts',
                'export function transitionErrorCode',
                '\n}',
            ],
            [
                'src/app-layer/usecases/contract.ts',
                'src/app-layer/domain/contract-status.ts',
                'export function contractTransitionErrorCode',
                '\n}',
            ],
            [
                'src/app-layer/usecases/public-farm-profile.ts',
                'src/app-layer/usecases/public-farm-profile.ts',
                'const HANDLE_REFUSAL_MESSAGES',
                '\n};',
            ],
        ];
        for (const [site, source, from, to] of cases) {
            const declared = [
                ...(DYNAMIC_CODE_SITES.find(([f]) => f === site)?.[2] ?? []),
            ].sort();
            expect(`${site}: ${derive(source, from, to).join(',')}`).toBe(
                `${site}: ${declared.join(',')}`,
            );
        }
    });

    it('a code in a MESSAGE is not read as a code — the second-arg control', () => {
        // `codedClientError(status, code, message)` puts the code SECOND, so
        // the scan reads argument two when argument one is a 3-digit status.
        // It must not do that otherwise, or an ALLCAPS token inside a message
        // becomes a phantom code — which is exactly the shape #1965 removed
        // from `Task is ${task.status}`.
        //
        // TREATMENT_ABANDONED is the real second-position code and must be
        // seen; PENDING_REVIEW is a status that has appeared in message text
        // and must not be.
        expect(thrown.has('TREATMENT_ABANDONED')).toBe(true);
        expect(thrown.has('PENDING_REVIEW')).toBe(false);
    });

    it('the detector sees a real code — the control it needs', () => {
        // Multi-line calls included: `MFA_CODE_INVALID` has its code on its
        // own line, and an earlier version of this scan missed exactly those.
        expect(thrown.has('TENANT_NOT_FOUND')).toBe(true);
        expect(thrown.has('MFA_CODE_INVALID')).toBe(true);
        expect(ENTRIED.has('TENANT_NOT_FOUND')).toBe(true);
        // And a code mentioned ONLY in spec prose is not "thrown".
        expect(thrown.has('THREAD_CLOSED')).toBe(false);
    });

    it('no NEW code lacks an entry', () => {
        const fresh = unentried
            .filter((c) => !excused.has(c))
            .map((c) => `  ${c} — thrown at ${[...thrown.get(c)!].join(', ')}, no errors.${c} in ${BG_CATALOGUE}`);
        expect(fresh.join('\n')).toBe('');
    });

    it('the BACKLOG is EMPTY — #1918 finished and cannot be reopened by a line', () => {
        // Deliberately separate from `no NEW code lacks an entry`, which
        // passes when a new code and its backlog entry land in the same diff.
        // This refuses that: the list is not a place to defer work any more.
        // If a code genuinely should not be entried, it belongs in
        // DELIBERATELY_UNENTRIED with a reason.
        expect(BACKLOG).toEqual([]);
    });

    it('both lists are exact — no name outlives what it excuses', () => {
        // A grandfathered name that has since been entried, or whose code is
        // gone, must be deleted. Otherwise the list accumulates slack until
        // it stops describing anything.
        const stale = [...excused]
            .filter((c) => !unentried.includes(c))
            .map((c) => `  ${c} — ${ENTRIED.has(c) ? 'now HAS an entry; delete it from the list' : 'no longer thrown anywhere; delete it'}`);
        expect(stale.sort().join('\n')).toBe('');
    });

    it('a deliberate exclusion carries a reason long enough to be one', () => {
        // Every excusing list, not just the first — #3395 added two and a
        // reason check that covered one of three would be the same gap this
        // guard exists to close, one level up.
        for (const [code, why] of [
            ...DELIBERATELY_UNENTRIED,
            ...CLIENT_COMPOSED_CODES,
            ...NEVER_EXPOSED_CODES,
        ]) {
            // A one-word "why" is how a decision becomes folklore.
            expect(`${code}: ${why.length > 80}`).toBe(`${code}: true`);
        }
    });

    it('every enumerated coded class RESOLVED to a position — #3395', () => {
        /*
         * The failure direction that matters. A class whose declaration this
         * derivation cannot find returns null, is filtered out of
         * `CODED_CLASS_CODE_INDEX`, never reaches `CODED_CLASS_CALL`, and its
         * codes leave the population — green, and quieter than before the
         * widening. That happened twice while writing it: once because
         * `CodedFailureError` is declared `extends Error implements
         * CodedFailure {` and the pattern wanted `extends X {`, and once
         * because its `code` parameter is `readonly code: string`.
         *
         * Both times the only symptom was three codes vanishing from a list of
         * twenty-four, which `both lists are exact` caught only because they
         * happened to be excused by name. A class added here and misspelled
         * would have no such backstop.
         */
        const EXPECTED_CLASSES = [
            'SpatialLimitError',
            'CodedFailureError',
            'DomainError',
            'NotFoundError',
            'ForbiddenError',
            'UnsupportedMediaTypeError',
            'GoneError',
            'ValidationError',
            'ConflictError',
        ];
        for (const c of EXPECTED_CLASSES) {
            expect(`${c}: ${typeof CODED_CLASS_CODE_INDEX[c]}`).toBe(`${c}: number`);
        }
        // The two that genuinely differ, derived rather than asserted by hand:
        // reading the second argument everywhere would take `details` for a
        // code (#1965's defect in a new place).
        expect(CODED_CLASS_CODE_INDEX.ValidationError).toBe(2);
        expect(CODED_CLASS_CODE_INDEX.ConflictError).toBe(2);
        expect(CODED_CLASS_CODE_INDEX.SpatialLimitError).toBe(1);
        // And a class that takes NO code must not resolve, or the detector
        // would read a message or a param bag as a refusal code.
        for (const c of ['UnauthorizedError', 'RateLimitedError', 'InternalError']) {
            expect(`${c}: ${codeArgIndexOf(c)}`).toBe(`${c}: null`);
        }
        // A name that does not exist at all resolves to null too, which is
        // what makes the loop above an assertion rather than a tautology.
        expect(codeArgIndexOf('NoSuchErrorClass')).toBeNull();
        // Collected by tests/reporters/denominator-summary.cjs via the `[tag]`.
        console.log(
            `[coded-class-index] ${Object.keys(CODED_CLASS_CODE_INDEX).length} class(es) resolved: `
                + Object.entries(CODED_CLASS_CODE_INDEX)
                    .map(([c, i]) => `${c}@${i}`)
                    .join(', '),
        );
    });

    it('the three lists are DISJOINT — one code, one reason', () => {
        // A code in two lists has two reasons, and deleting it from one leaves
        // it excused by the other with nothing saying so. That is how an
        // exemption survives the removal of its own justification.
        const all = [
            ...DELIBERATELY_UNENTRIED.map(([c]) => c),
            ...CLIENT_COMPOSED_CODES.map(([c]) => c),
            ...NEVER_EXPOSED_CODES.map(([c]) => c),
        ];
        const dupes = all.filter((c, i) => all.indexOf(c) !== i);
        expect(dupes).toEqual([]);
        // And the union really is what `excused` is built from, so none of the
        // three can be dropped from that set without this failing.
        expect([...excused].sort()).toEqual([...new Set(all)].sort());
    });

    it('the new lists stay OUT of the published 403 claim — #3395', () => {
        /*
         * `UNTRANSLATED_REFUSAL_CODES` is interpolated into the shared 403
         * description, which tells every consumer that `message` is safe to
         * render except for the codes it names. Not one code in either new
         * list is a 403 — they are 413, 422 and job-failure stamps — so adding
         * them there would put a sentence about them into ~476 responses they
         * cannot appear in.
         *
         * Asserted rather than left to care, because the parity test above
         * compares `UNTRANSLATED_REFUSAL_CODES` to `DELIBERATELY_UNENTRIED`
         * alone, and the obvious "fix" when that fails is to widen the
         * published list.
         */
        const published = new Set<string>(UNTRANSLATED_REFUSAL_CODES);
        for (const [code] of [...CLIENT_COMPOSED_CODES, ...NEVER_EXPOSED_CODES]) {
            expect(`${code} published: ${published.has(code)}`).toBe(`${code} published: false`);
        }
    });

    it('the PUBLISHED exception list says the same thing as this one — #3351', () => {
        // The shared 403 description tells every API consumer that `message`
        // is safe to render, naming the codes for which it is not. That is a
        // claim in the contract about this list, and until #3351 the spec
        // asserted the migration was INCOMPLETE while this backlog had been
        // empty for batches — a sentence embedded in ~405 responses, advising
        // every client to distrust `message` on grounds that had stopped
        // holding.
        //
        // Compared as SETS in both directions, which is what makes it a
        // derivation rather than a second copy: a code entering
        // DELIBERATELY_UNENTRIED without reaching the spec reddens here, and
        // so does one leaving. #3326 is the shape this prevents — a
        // hand-written count beside a hand-written list drifted from nine to
        // fourteen with every suite green, because nothing compared them.
        const published = [...UNTRANSLATED_REFUSAL_CODES].sort();
        const local = DELIBERATELY_UNENTRIED.map(([code]) => code).sort();

        // A control: an empty list on either side would satisfy a one-way
        // containment check and means the opposite of what it looks like.
        expect(published.length).toBeGreaterThan(0);
        expect(published).toEqual(local);
    });
});
