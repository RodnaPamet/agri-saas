/**
 * POST /api/t/[tenantSlug]/locations/[id]/spatial-import
 *
 * Stages a parcel-boundary upload (shapefile .zip / KML / KMZ / GeoJSON) and
 * enqueues the off-thread `spatial-import` job. The handler's contract
 * is just "validate cheaply + stage + enqueue"; the worker parses,
 * validates topology, and reconciles the location's parcels.
 *
 * Abuse hardening (Epic harden-security #2): the parse never runs on the
 * request thread, and the per-format byte cap (shapefile 5 MB /
 * GeoJSON·KML 10 MB) is enforced HERE, so an oversized upload gets an
 * immediate 413 and is never staged, scanned or parsed.
 *
 * It is NOT enforced before the body is buffered, which is what this docblock
 * said until #3309. `req.formData()` reads the whole multipart body into memory
 * before there is a `file.size` to check. What bounds that read is the proxy
 * body limit in `next.config.js` (`SPATIAL_UPLOAD_MAX_BODY_BYTES`): Next
 * truncates any longer body before this handler runs. The one refusal that
 * comes before the parse is the `Content-Length` check below — and it exists
 * because a truncated body cannot be parsed at all, so a file far over its cap
 * used to get a 500 here rather than this route's 413.
 */
import { NextRequest } from 'next/server';
import { UPLOAD_LIMIT } from '@/lib/security/rate-limit';
import { getTenantCtx } from '@/app-layer/context';
import { stageLocationSpatialImport } from '@/app-layer/usecases/spatial-import';
import { withApiErrorHandling } from '@/lib/errors/api';
import {
    codedBadRequest,
    codedClientError,
    codedUnsupportedMediaType,
} from '@/lib/errors/types';
import { jsonResponse } from '@/lib/api-response';
import { detectFormat, SPATIAL_UPLOAD_EXTENSIONS } from '@/lib/spatial/parse';
import {
    assertUploadBodyWithinLimit,
    assertUploadWithinSize,
    SpatialLimitError,
} from '@/lib/spatial/limits';

/**
 * A `SpatialLimitError` as the coded 4xx it describes; anything else as it was.
 *
 * THE refusal a farmer actually meets, and the one a literal-string detector
 * cannot see: `{ error: err.message }` was a VARIABLE, so #1447's
 * `{ error: '<string>' }` scan — and my own re-measurement of it — both missed
 * this line while counting the three bare refusals below. #1447 said its
 * numbers were "a floor for that pattern, not the total of all shape
 * divergence"; this is what that means in practice, and it was the most
 * user-visible instance of all.
 *
 * `err.code` and not `err.code ?? 'SPATIAL_UPLOAD_REJECTED'`. The fallback was
 * unreachable the day it was written — every thrower in the tree passed a code
 * — so it documented a code the server could not send, which agrent-ios
 * flagged. `code` is REQUIRED on `SpatialLimitError` as of #1447, so the type
 * now carries the guarantee the `??` was pretending to need.
 */
function asClientError(err: unknown): unknown {
    if (err instanceof SpatialLimitError) {
        return codedClientError(err.statusCode, err.code, err.message, err.params);
    }
    return err;
}

export const POST = withApiErrorHandling(async (req: NextRequest, { params: paramsPromise }: { params: Promise<{ tenantSlug: string; id: string }> }) => {
    const params = await paramsPromise;
    const ctx = await getTenantCtx(params, req);

    // Before the parse, on the DECLARED length (#3309). A body over
    // `SPATIAL_UPLOAD_MAX_BODY_BYTES` is over every format's cap, so it gets the
    // same 413 code without being parsed. It also may not reach this handler
    // whole: `next.config.js` sets the proxy's limit to that number, the proxy
    // truncates anything longer, and `req.formData()` throws on what is left,
    // which reached the farmer as a 500. With no `Content-Length` (chunked)
    // that 500 still happens (#3319).
    try {
        assertUploadBodyWithinLimit(req.headers.get('content-length'));
    } catch (err) {
        throw asClientError(err);
    }

    // Reads the WHOLE body into memory. Everything below runs after that.
    const formData = await req.formData();
    const file = formData.get('file');
    // CODED refusals (#1447). Owner-authorised 2026-10-11, and the reason is a
    // farmer: agrent-ios passes a refusal SENTENCE straight through when there
    // is no code to translate by, so «File exceeds the 5 MB limit» was being
    // shown in English on a Bulgarian upload screen. These are the only bare
    // refusals the phone can reach.
    //
    // The message stays as the English fallback for a client that does not
    // recognise the code; the client composes its own sentence from the code
    // and `params`.
    if (!file || !(file instanceof File)) {
        throw codedBadRequest('FILE_REQUIRED', 'No file was included in the form data.');
    }
    if (file.size === 0) {
        throw codedBadRequest('FILE_EMPTY', 'The uploaded file has no content.');
    }
    const lower = (file.name || '').toLowerCase();
    if (!SPATIAL_UPLOAD_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
        // 415, NOT 400: the status is documented and a client may branch on it
        // before reading the body. `allowed` travels as a param so the client
        // can list the extensions itself rather than parsing them out of an
        // English sentence.
        throw codedUnsupportedMediaType(
            'UNSUPPORTED_FILE_TYPE',
            'Upload a shapefile (.zip), KML (.kml/.kmz), or GeoJSON (.geojson/.json).',
            { allowed: SPATIAL_UPLOAD_EXTENSIONS.join(' ') },
        );
    }

    // Per-format byte cap — enforced on `file.size`, AFTER `req.formData()`
    // has already buffered the body (this comment said "BEFORE buffering"
    // until #3309; there is no way to read a multipart part's size without
    // reading the part). What it still guarantees is that an oversized file
    // is never copied into a Buffer, staged, scanned or parsed. detectFormat
    // is non-null here (extension already validated above).
    const format = detectFormat(file.name, file.type || undefined)!;
    try {
        assertUploadWithinSize(format, file.size);
    } catch (err) {
        throw asClientError(err);
    }

    // Optional default crop for every imported parcel (#7). A blank value
    // (the "mixed / set later" choice) is treated as unset by the usecase.
    const cropRaw = formData.get('cropType');
    const cropType = typeof cropRaw === 'string' && cropRaw.trim().length > 0 ? cropRaw.trim() : undefined;

    const buffer = Buffer.from(await file.arrayBuffer());
    const result = await stageLocationSpatialImport(ctx, params.id, {
        filename: file.name,
        buffer,
        mimeType: file.type || undefined,
        cropType,
        askAboutMissing: formData.get('missing') === 'ask',
    });

    // 202 Accepted — the parse + persist runs off-thread. The client
    // polls GET .../spatial-import/:jobId for completion.
    return jsonResponse({ ...result, status: 'queued' }, { status: 202 });
}, { rateLimit: { config: UPLOAD_LIMIT, scope: 'spatial-import-upload' } });
