import { ZodError } from 'zod';
import { env } from '@/env';
import { uniqueViolationTargets } from './unique-violation';

/**
 * Standard API Error Response Shape
 * This ensures all API errors (4xx, 5xx) look the same to clients.
 */
export type ApiErrorResponse = {
    error: {
        code: string;          // e.g., "VALIDATION_ERROR", "UNAUTHORIZED", "INTERNAL", "NOT_FOUND"
        message: string;       // Safe, user-facing error message
        requestId?: string;    // Correlation ID for logs
        details?: unknown;     // Optional safe details (like Zod validation issues)
        /**
         * Named values for a client to interpolate into its TRANSLATED
         * message. Ids and quantities only — see `ErrorParams`.
         */
        params?: Readonly<Record<string, string | number>>;
    };
};

/**
 * Custom AppError for internal throwing.
 * Use these to safely bubble up known errors to the `withApiErrorHandling` wrapper.
 */
/**
 * Values a client may interpolate into a TRANSLATED message.
 *
 * Named keys, never positional: a Bulgarian sentence does not put the id
 * where an English one does, and a positional `{0}` forces the translation
 * to follow English word order — which is the class of bug the whole
 * coded-error exercise exists to remove, reintroduced at the last step.
 *
 * **NEVER PERSONAL DATA.** Ids and quantities only. Names, emails, EGN and
 * anything an operator typed are out, and this is not a style rule: the
 * repo already learned it the expensive way. `ParcelLease.lessorName` and
 * `lessorEik` are in ENCRYPTED_FIELDS *because* they are personal data
 * about a third party, and they still reached plaintext `localStorage`,
 * because persisting them required nobody's decision. A params value is the
 * same accident — a field careful at rest, handed to a client in the clear
 * because an error message wanted to name something.
 *
 * `tests/guards/error-params-carry-no-pii.test.ts` refuses a key that reads
 * personal.
 */
export type ErrorParams = Readonly<Record<string, string | number>>;

export class AppError extends Error {
    public readonly code: string;
    /** See {@link ErrorParams} — named, non-personal, for translation. */
    public readonly params?: ErrorParams;
    public readonly status: number;
    public readonly expose: boolean;
    public readonly details?: unknown;

    constructor(
        message: string,
        code: string,
        status: number,
        expose: boolean = true,
        details?: unknown,
        params?: ErrorParams
    ) {
        super(message);
        this.name = 'AppError';
        this.code = code;
        this.params = params;
        this.status = status;
        this.expose = expose;
        this.details = details;

        // Ensure accurate stack traces in V8 environments
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, this.constructor);
        }
    }
}

// ── Typed Error Subclasses ──
// These allow `instanceof` discrimination in catch blocks and tests,
// while preserving the same code/status/expose semantics as the base AppError.

export class ValidationError extends AppError {
    constructor(message: string, details?: unknown, code = 'BAD_REQUEST', params?: ErrorParams) {
        super(message, code, 400, true, details, params);
        this.name = 'ValidationError';
    }
}

export class NotFoundError extends AppError {
    constructor(message: string = 'Not Found', code = 'NOT_FOUND', params?: ErrorParams) {
        super(message, code, 404, true, undefined, params);
        this.name = 'NotFoundError';
    }
}

/**
 * 415, with a client-switchable code (#1447).
 *
 * `toApiErrorResponse` reads `status` off any `AppError`, so a subclass is all
 * this needs — there is no instanceof switch to extend. Added because the
 * spatial-import upload refuses an unsupported extension with a 415 and had no
 * way to carry a code on it.
 *
 * NOT folded into `DomainError`: its `domainCode` is a closed union, so a
 * caller-supplied code would not type-check, and the point of a coded refusal
 * is that the CALLER names the condition.
 */
export class UnsupportedMediaTypeError extends AppError {
    constructor(
        message: string = 'Unsupported Media Type',
        code = 'UNSUPPORTED_MEDIA_TYPE',
        params?: ErrorParams,
    ) {
        super(message, code, 415, true, undefined, params);
        this.name = 'UnsupportedMediaTypeError';
    }
}

export class ForbiddenError extends AppError {
    /**
     * `details` is the STRUCTURED half, and it exists because `params` cannot
     * carry a list.
     *
     * `ErrorParams` is `Record<string, string | number>` by design — named
     * values a client interpolates into its own TRANSLATED sentence — so a
     * refusal that needs to say WHICH of twenty ids it refused has nowhere to
     * put them. A comma-joined string would fit the type and be the wrong
     * thing: it is not interpolatable copy, and the client would have to parse
     * a sentence fragment back into a list.
     *
     * So the two channels divide by purpose: `params` carries the counts the
     * translation interpolates, `details` carries the ids the client acts on.
     * `codedBadRequest` and `codedConflict` already had exactly this pair;
     * this is the third.
     */
    constructor(
        message: string = 'Forbidden',
        code = 'FORBIDDEN',
        params?: ErrorParams,
        details?: unknown,
    ) {
        super(message, code, 403, true, details, params);
        this.name = 'ForbiddenError';
    }
}

export class UnauthorizedError extends AppError {
    constructor(message: string = 'Unauthorized') {
        super(message, 'UNAUTHORIZED', 401, true);
        this.name = 'UnauthorizedError';
    }
}

export class ConflictError extends AppError {
    constructor(message: string = 'Conflict', details?: unknown, code = 'CONFLICT', params?: ErrorParams) {
        super(message, code, 409, true, details, params);
        this.name = 'ConflictError';
    }
}

export class RateLimitedError extends AppError {
    constructor(message: string = 'Too many requests') {
        super(message, 'RATE_LIMITED', 429, true);
        this.name = 'RateLimitedError';
    }
}

/**
 * 503 `SERVER_BUSY`: the server is at a bound it set itself, and the same
 * request can succeed shortly. `withApiErrorHandling` turns
 * `retryAfterSeconds` into the `Retry-After` header.
 *
 * Its own class so the metrics can tell a deliberate refusal from a fault: a
 * person sending many files at once must not read as the service failing.
 */
export class ServerBusyError extends AppError {
    constructor(
        message: string,
        public readonly retryAfterSeconds: number,
    ) {
        super(message, 'SERVER_BUSY', 503, true);
        this.name = 'ServerBusyError';
    }
}

export class GoneError extends AppError {
    /**
     * `code` is overridable, as `ConflictError`'s is — #3348.
     *
     * 410 is the right status for an invite that expired, was revoked or was
     * already redeemed, and all three answered the single code `GONE`. The
     * accept-redirect routes put the refusal into a query parameter their
     * invite page displays, so without a code there was nothing to put there
     * but `err.message`: English developer prose, rendered to a farmer whose
     * profile says Bulgarian.
     */
    constructor(message: string = 'Gone', code = 'GONE', params?: ErrorParams) {
        super(message, code, 410, true, undefined, params);
        this.name = 'GoneError';
    }
}

export class InternalError extends AppError {
    constructor(message: string = 'Internal Server Error') {
        super(message, 'INTERNAL', 500, false);
        this.name = 'InternalError';
    }
}

// ── Domain-Specific Error Codes ──
// Use these for errors that need machine-readable discrimination beyond HTTP status.

export type DomainErrorCode =
    | 'TENANT_ISOLATION_VIOLATION'
    | 'STALE_DATA'
    | 'DEPRECATED_RESOURCE'
    | 'CONFIGURATION_ERROR'
    | 'EXTERNAL_SERVICE_ERROR'
    | 'PAYLOAD_TOO_LARGE';

export class DomainError extends AppError {
    public readonly domainCode: DomainErrorCode;

    constructor(message: string, domainCode: DomainErrorCode, status: number = 400, details?: unknown) {
        super(message, domainCode, status, status < 500, details);
        this.name = 'DomainError';
        this.domainCode = domainCode;
    }
}

// ── Type Guard ──

export function isAppError(error: unknown): error is AppError {
    return error instanceof AppError;
}

// ── Shortcut Factory Helpers (backward-compatible) ──
// These now return typed subclass instances for instanceof discrimination
// while preserving the same API: throw badRequest('msg')

export const badRequest = (message: string, details?: unknown) =>
    new ValidationError(message, details);

export const unauthorized = (message: string = 'Unauthorized') =>
    new UnauthorizedError(message);

export const forbidden = (message: string = 'Forbidden') =>
    new ForbiddenError(message);

export const notFound = (message: string = 'Not Found') =>
    new NotFoundError(message);

export const conflict = (message: string = 'Conflict') =>
    new ConflictError(message);

// ── Coded failures ──
//
// A CODE is what a client can translate; the message is the English
// fallback for a code the client does not recognise. Same contract as
// `explainRefusal` in `@/lib/grain/uncertainty`, and the shape CLAUDE.md
// already mandates for email: "a value shown to a recipient must not be a
// pre-rendered sentence".
//
// Code FIRST, deliberately. Twenty-five call sites across five usecases
// were already written that way — badRequest('INVALID_CROP_TYPE', 'Crop
// type not found…')` — against a `(message, details)` signature, which
// put the CODE in the message field and buried the sentence in `details`.
// An operator on the phone read `"message":"INVALID_CROP_TYPE"`. The
// convention was right and only the function it called was wrong, so
// these helpers take the arguments in the order people were already
// writing them and the migration is a rename.
//
// See docs/i18n-airtight-roadmap.md. `tests/guards/no-server-authored-
// user-copy.test.ts` exempts a coded throw from its ratchet, so reaching
// for one of these lowers the count rather than merely not raising it.

export const codedBadRequest = (
    code: string,
    message: string,
    params?: ErrorParams,
    details?: unknown,
) => new ValidationError(message, details, code, params);

export const codedNotFound = (code: string, message: string, params?: ErrorParams) =>
    new NotFoundError(message, code, params);

export const codedForbidden = (
    code: string,
    message: string,
    params?: ErrorParams,
    details?: unknown,
) => new ForbiddenError(message, code, params, details);

export const codedUnsupportedMediaType = (
    code: string,
    message: string,
    params?: ErrorParams,
) => new UnsupportedMediaTypeError(message, code, params);

/**
 * A coded refusal at an arbitrary 4xx — for a status with no helper of its own.
 *
 * Used by the spatial-import upload, whose size cap answers 413 and whose
 * vertex/complexity caps answer 422. Both carry the size, the limit and the
 * format as params so a client can compose its own sentence; see
 * `SpatialLimitError`.
 */
export const codedClientError = (
    status: number,
    code: string,
    message: string,
    params?: ErrorParams,
) => new AppError(message, code, status, true, undefined, params);

export const codedConflict = (
    code: string,
    message: string,
    params?: ErrorParams,
    details?: unknown,
) => new ConflictError(message, details, code, params);

export const rateLimited = (message: string = 'Too many requests') =>
    new RateLimitedError(message);

export const gone = (message: string = 'Gone') =>
    new GoneError(message);

export const codedGone = (code: string, message: string, params?: ErrorParams) =>
    new GoneError(message, code, params);

export const internal = (message: string = 'Internal Server Error') =>
    new InternalError(message);

// ── Domain-Specific Factories ──

export const tenantIsolationViolation = (message: string = 'Tenant isolation violation') =>
    new DomainError(message, 'TENANT_ISOLATION_VIOLATION', 403);

export const staleData = (
    message: string = 'Data has been modified by another user',
    details?: unknown,
) => new DomainError(message, 'STALE_DATA', 409, details);

export const deprecatedResource = (message: string = 'This resource is no longer supported') =>
    new DomainError(message, 'DEPRECATED_RESOURCE', 410);

export const configurationError = (message: string) =>
    new DomainError(message, 'CONFIGURATION_ERROR', 500);

export const externalServiceError = (message: string) =>
    new DomainError(message, 'EXTERNAL_SERVICE_ERROR', 502);

/**
 * Converts ANY thrown error into a safe ApiErrorResponse payload
 * and determines the correct HTTP status code.
 */
export function toApiErrorResponse(error: unknown, requestId?: string): { payload: ApiErrorResponse, status: number } {
    let payload: ApiErrorResponse = {
        error: {
            code: 'INTERNAL',
            message: 'An unexpected internal server error occurred',
            requestId
        }
    };
    let status = 500;

    if (error instanceof AppError) {
        status = error.status;
        payload.error.code = error.code;
        payload.error.message = error.expose ? error.message : 'An error occurred';
        if (error.details) payload.error.details = error.details;
        if (error.params) payload.error.params = error.params;
    } else if (error instanceof ZodError) {
        status = 400;
        payload.error.code = 'VALIDATION_ERROR';
        payload.error.message = 'Invalid request payload';
        payload.error.details = error.issues.map(iss => ({
            path: iss.path,
            code: iss.code,
            message: iss.message
        }));
        // Prisma known error detection (without explicitly importing Prisma to keep Edge safe)
    } else if (typeof error === 'object' && error !== null && 'code' in error && typeof (error as Record<string, unknown>).code === 'string') {
        const prismaError = error as { code: string; meta?: { target?: unknown }; message?: string };
        if (prismaError.code === 'P2002') {
            status = 409;
            payload.error.code = 'CONFLICT';
            payload.error.message = 'A resource with that unique constraint already exists';
            // `meta.target` alone is populated only for indexes Prisma models
            // from the schema. A PARTIAL or EXPRESSION index lives in raw SQL —
            // Prisma can express neither — and under the Prisma 7 pg adapter such
            // a violation arrives with `meta.target` undefined and the constraint
            // nested at `meta.driverAdapterError.cause.constraint`. So every
            // raw-SQL unique index in this repo produced a 409 whose `details`
            // was absent: a client told that something unique collided, with no
            // indication of what (#1500). Measured against the real database.
            //
            // Best-effort BY DESIGN, confirmed with agrent-ios: the array may
            // hold column names (schema index) or an index name (raw SQL), and
            // those are different kinds of string. iOS reads `details` on a 409
            // for exactly one thing — `STALE_DATA`'s currentVersion /
            // expectedVersion object, which is a different code set elsewhere and
            // is untouched here — and decodes this field with `try?`, so a shape
            // it does not expect costs that field and never the envelope. An
            // index name is less useful than columns and more honest than
            // nothing.
            //
            // `uniqueViolationTargets` deliberately omits
            // `cause.originalMessage`, which carries the offending VALUE. This is
            // the site that makes that non-negotiable: whatever it returns lands
            // in a client-facing field.
            const targets = uniqueViolationTargets(error);
            if (targets.length > 0) payload.error.details = targets;
        } else if (prismaError.code === 'P2025') {
            status = 404;
            payload.error.code = 'NOT_FOUND';
            payload.error.message = 'Resource not found or already deleted';
        }
    }

    // Never leak stack traces or raw messages for 500s unless in strict dev mode testing
    if (status === 500 && env.NODE_ENV === 'test' && error instanceof Error && 'testExpose' in error && (error as Error & { testExpose?: unknown }).testExpose) {
        payload.error.details = error.message;
    }

    return { payload, status };
}
