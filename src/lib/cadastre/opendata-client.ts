/**
 * КАИС OpenData client — PURE HTTP, no DB.
 *
 * КАИС (Кадастрално-административна информационна система, kais.cadastre.bg) is
 * the Bulgarian cadastre agency's (АГКК) public OpenData portal. It publishes,
 * per settlement (ЕКАТТЕ), a shapefile ZIP of the cadastral map. This client
 * fetches ONLY the land-parcels archive ("поземлени имоти.zip" — geometry +
 * cadastral identifier + land-use). It NEVER fetches the ownership registers
 * ("собственост*.zip"), which carry personal data (see PRIVACY below).
 *
 * ## Wire protocol (verified live from the production VM, 2026-07-13)
 *
 * The portal is a Kendo UI FileManager backed by an anti-forgery-protected
 * directory API. The verified flow:
 *   1. `GET /bg/OpenData` (HTML) → capture the anti-forgery COOKIE (Set-Cookie)
 *      AND scrape the hidden `__RequestVerificationToken` field. Both are
 *      required together on every POST.
 *   2. `POST /bg/OpenData/Read` — form body `target=<parentPath>` +
 *      `__RequestVerificationToken=<tok>`, header `RequestVerificationToken:
 *      <tok>`, the cookie. `target=""` returns the 28 oblasti. The drill-down
 *      key is **`target`** (a plain `path=` field is ignored — the open item
 *      the earlier discovery left). Response: a JSON array of
 *      `{ Name, Path, Extension, IsDirectory, HasDirectories, Size,
 *        ModifiedUtc, … }`. Path separator is `/`. Tree depth:
 *      oblast → община → settlement `"гр./с. <name> (<ЕКАТТЕ>)"` → files.
 *   3. `GET /bg/OpenData/Download?path=<url-encoded Path>` → the ZIP bytes.
 *
 * Contract (mirrors the SoilGrids client): a per-request AbortController
 * timeout, a throw on any non-2xx, and a `baseUrl` / `fetchImpl` override so
 * unit tests inject a fake transport and never touch the network.
 *
 * ## PRIVACY
 * Only "поземлени имоти.zip" is downloaded. The ownership archives
 * ("собственост ПИ / сгради / СОС.zip") are personal data — a CC-licensed
 * OpenData portal is NOT a GDPR waiver — and are never requested or persisted.
 *
 * @module lib/cadastre/opendata-client
 */

const DEFAULT_TIMEOUT_MS = 20_000;
/** Land-parcels file name (Name field, sans extension) — the ONLY file we pull. */
const LAND_PARCELS_NAME = 'поземлени имоти';
/** Ownership-register name prefix — never fetched by the GEOMETRY path. */
const OWNERSHIP_NAME_PREFIX = 'собственост';
/**
 * The LAND-PARCEL ownership register name. Fetched ONLY by
 * `fetchOwnershipArchive`, whose caller keeps LEGAL ENTITIES and drops every
 * physical person (masked at source) via `lib/cadastre/ownership.ts`. The
 * building/SOS ownership registers („собственост сгради/СОС") are never fetched.
 */
const OWNERSHIP_LAND_PARCELS_NAME = 'собственост пи';
/** Hard cap on a downloaded archive (a settlement land-parcels ZIP is ~1–8 MB). */
const DEFAULT_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** Runaway guard on the directory walk (Read calls) when resolving an ЕКАТТЕ. */
const DEFAULT_MAX_WALK_NODES = 6000;

/** One row of a КАИС directory listing. */
export interface KaisEntry {
    Name: string;
    Path: string;
    Extension: string;
    IsDirectory: boolean;
    HasDirectories: boolean;
    Size: number;
    ModifiedUtc?: string;
    Modified?: string;
}

export interface CadastreOpenDataOptions {
    /** Base URL (CADASTRE_OPENDATA_INDEX_URL). Required — feature is env-gated. */
    baseUrl: string;
    /** Per-request timeout (ms). */
    timeoutMs?: number;
    /** Max bytes for a downloaded archive (defence against a huge response). */
    maxArchiveBytes?: number;
    /** Max Read calls during an ЕКАТТЕ walk (runaway guard). */
    maxWalkNodes?: number;
    /** Injected transport for tests. Defaults to global `fetch`. */
    fetchImpl?: typeof fetch;
}

/**
 * - `not_found` — a COMPLETE walk (every oblast and община listed something)
 *   found no settlement folder for the ЕКАТТЕ. The only code that says "КАИС
 *   publishes no such settlement".
 * - `no_archive` — the settlement folder IS there but the wanted file is not in
 *   it. Not "no such settlement": КАИС regenerates archives per oblast on a
 *   rolling cycle (`archive-freshness.ts`), so this can be a folder caught
 *   mid-regeneration.
 * - `protocol` — the portal answered something the walk cannot trust,
 *   including a walk that found nothing while some listing on the way was
 *   empty (an outage that still says 200 makes the walk inconclusive).
 */
export type CadastreOpenDataErrorCode = 'http' | 'not_found' | 'no_archive' | 'too_large' | 'walk_budget' | 'protocol';

export class CadastreOpenDataError extends Error {
    constructor(message: string, readonly code: CadastreOpenDataErrorCode) {
        super(message);
        this.name = 'CadastreOpenDataError';
    }
}

/** Resolved settlement land-parcels archive. */
export interface FetchedArchive {
    ekatte: string;
    /** The ZIP bytes ("поземлени имоти.zip"). */
    buffer: Buffer;
    /** The КАИС tree Path the archive resolved from (provenance). */
    sourcePath: string;
    /** The entry's ModifiedUtc (freshness stamp), ISO string. */
    sourceDate: string;
    sizeBytes: number;
}

interface Session {
    cookie: string;
    token: string;
}

export class CadastreOpenDataClient {
    private readonly baseUrl: string;
    private readonly timeoutMs: number;
    private readonly maxArchiveBytes: number;
    private readonly maxWalkNodes: number;
    private readonly fetchImpl: typeof fetch;

    constructor(opts: CadastreOpenDataOptions) {
        if (!opts.baseUrl) throw new CadastreOpenDataError('baseUrl is required', 'protocol');
        this.baseUrl = opts.baseUrl.replace(/\/$/, '');
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.maxArchiveBytes = opts.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
        this.maxWalkNodes = opts.maxWalkNodes ?? DEFAULT_MAX_WALK_NODES;
        this.fetchImpl = opts.fetchImpl ?? fetch;
    }

    private async withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        try {
            return await fn(controller.signal);
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * Step 1 — open a session: GET the landing page, capture the anti-forgery
     * cookie + the hidden `__RequestVerificationToken`.
     */
    private async openSession(): Promise<Session> {
        return this.withTimeout(async (signal) => {
            const res = await this.fetchImpl(`${this.baseUrl}/bg/OpenData`, {
                method: 'GET',
                headers: { Accept: 'text/html' },
                signal,
            });
            if (!res.ok) {
                throw new CadastreOpenDataError(`OpenData landing returned ${res.status}`, 'http');
            }
            const cookie = extractCookies(res);
            const html = await res.text();
            const token = extractToken(html);
            if (!token) {
                throw new CadastreOpenDataError('anti-forgery token not found on OpenData landing', 'protocol');
            }
            return { cookie, token };
        });
    }

    /** Step 2 — list a directory: POST /Read with the drill-down `target`. */
    private async read(session: Session, target: string): Promise<KaisEntry[]> {
        return this.withTimeout(async (signal) => {
            const body = new URLSearchParams();
            body.set('target', target);
            body.set('__RequestVerificationToken', session.token);
            const res = await this.fetchImpl(`${this.baseUrl}/bg/OpenData/Read`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/x-www-form-urlencoded',
                    Accept: 'application/json',
                    RequestVerificationToken: session.token,
                    'X-Requested-With': 'XMLHttpRequest',
                    ...(session.cookie ? { Cookie: session.cookie } : {}),
                },
                body: body.toString(),
                signal,
            });
            if (!res.ok) {
                throw new CadastreOpenDataError(`OpenData Read(${target}) returned ${res.status}`, 'http');
            }
            const json = (await res.json()) as unknown;
            if (!Array.isArray(json)) {
                throw new CadastreOpenDataError('OpenData Read did not return an array', 'protocol');
            }
            return json as KaisEntry[];
        });
    }

    /** Step 3 — download a file by its КАИС Path (bytes, capped). */
    private async download(session: Session, path: string): Promise<Buffer> {
        return this.withTimeout(async (signal) => {
            const url = `${this.baseUrl}/bg/OpenData/Download?path=${encodeURIComponent(path)}`;
            const res = await this.fetchImpl(url, {
                method: 'GET',
                headers: {
                    Accept: 'application/zip,application/octet-stream',
                    ...(session.cookie ? { Cookie: session.cookie } : {}),
                },
                signal,
            });
            if (!res.ok) {
                throw new CadastreOpenDataError(`OpenData Download returned ${res.status}`, 'http');
            }
            const len = Number(res.headers.get('content-length') ?? '0');
            if (len && len > this.maxArchiveBytes) {
                throw new CadastreOpenDataError(
                    `archive is ${len} bytes, exceeds cap ${this.maxArchiveBytes}`,
                    'too_large',
                );
            }
            const buf = Buffer.from(await res.arrayBuffer());
            if (buf.byteLength > this.maxArchiveBytes) {
                throw new CadastreOpenDataError(
                    `archive is ${buf.byteLength} bytes, exceeds cap ${this.maxArchiveBytes}`,
                    'too_large',
                );
            }
            return buf;
        });
    }

    /**
     * `fetchIndex()` — the top-level index (28 oblasti). Cheap probe used by the
     * env-gate health check and by tests to assert the session flow works.
     */
    async fetchIndex(): Promise<KaisEntry[]> {
        const session = await this.openSession();
        return this.read(session, '');
    }

    /**
     * Walk the tree oblast → община → settlement and list the files of the
     * settlement whose folder Name embeds `(<ekatte>)`. Early-terminates on the
     * first match; a `maxWalkNodes` budget guards against a runaway walk.
     *
     * Throws `not_found` ONLY after a complete walk. A listing on the way that
     * holds no directory — an oblast with no община, an община with no
     * settlement — is skipped, but if the settlement is then not found the walk
     * is inconclusive and throws `protocol` instead: an empty listing is
     * exactly what a portal outage that still answers 200 looks like, and
     * `not_found` is read as "КАИС has no such settlement" (the cadastre lookup
     * believes that for a day, #3307). An empty listing does not stop the walk,
     * so a settlement further on is still found.
     */
    private async listSettlementFiles(session: Session, ekatte: string): Promise<KaisEntry[]> {
        const marker = `(${ekatte})`;
        let nodes = 0;
        let emptyListings = 0;

        const oblasti = assertListsOblasti(await this.read(session, ''));
        nodes++;
        for (const oblast of oblasti) {
            if (!oblast.IsDirectory) continue;
            const obshtini = await this.read(session, oblast.Path);
            if (++nodes > this.maxWalkNodes) {
                throw new CadastreOpenDataError(`walk exceeded ${this.maxWalkNodes} nodes`, 'walk_budget');
            }
            if (!listsDirectories(obshtini)) {
                emptyListings++;
                continue;
            }
            for (const obshtina of obshtini) {
                if (!obshtina.IsDirectory) continue;
                const settlements = await this.read(session, obshtina.Path);
                if (++nodes > this.maxWalkNodes) {
                    throw new CadastreOpenDataError(`walk exceeded ${this.maxWalkNodes} nodes`, 'walk_budget');
                }
                if (!listsDirectories(settlements)) {
                    emptyListings++;
                    continue;
                }
                const match = settlements.find((s) => s.IsDirectory && s.Name.includes(marker));
                if (!match) continue;

                return this.read(session, match.Path);
            }
        }
        if (emptyListings > 0) {
            throw new CadastreOpenDataError(
                `ЕКАТТЕ ${ekatte} not found, but ${emptyListings} listing(s) on the walk held no directory — inconclusive`,
                'protocol',
            );
        }
        throw new CadastreOpenDataError(`ЕКАТТЕ ${ekatte} not found in the КАИС index`, 'not_found');
    }

    /**
     * `fetchArchive(ekatte)` — resolve a settlement's land-parcels ZIP.
     *
     * Finds the settlement's folder (`listSettlementFiles`), then downloads ONLY
     * "поземлени имоти.zip" from it. Throws `not_found` when a complete walk
     * finds no such settlement, and `no_archive` when the folder is there
     * without the land-parcels file.
     */
    async fetchArchive(ekatte: string): Promise<FetchedArchive> {
        const session = await this.openSession();
        const files = await this.listSettlementFiles(session, ekatte);
        const landParcels = files.find(
            (f) =>
                !f.IsDirectory &&
                f.Extension.toLowerCase() === '.zip' &&
                f.Name.trim().toLowerCase() === LAND_PARCELS_NAME,
        );
        if (!landParcels) {
            // Never fall back to an ownership register.
            throw new CadastreOpenDataError(
                `settlement ${ekatte} has no "${LAND_PARCELS_NAME}" archive`,
                'no_archive',
            );
        }
        // Defence-in-depth: refuse anything that looks like ownership.
        if (landParcels.Name.trim().toLowerCase().startsWith(OWNERSHIP_NAME_PREFIX)) {
            throw new CadastreOpenDataError('refusing to fetch an ownership register', 'protocol');
        }
        const buffer = await this.download(session, landParcels.Path);
        return {
            ekatte,
            buffer,
            sourcePath: landParcels.Path,
            sourceDate: landParcels.ModifiedUtc ?? landParcels.Modified ?? new Date().toISOString(),
            sizeBytes: buffer.byteLength,
        };
    }

    /**
     * `fetchOwnershipArchive(ekatte)` — resolve a settlement's LAND-PARCEL
     * ownership register („собственост ПИ.zip"). Same tree walk as
     * `fetchArchive`, targeting the ownership archive instead of the geometry
     * one. The register is an `.xlsx` that КАИС masks at source; the caller
     * (`cadastre-owners` usecase) passes it through `lib/cadastre/ownership.ts`,
     * which keeps ONLY legal entities (readable name + numeric ЕИК) and drops
     * every physical person BEFORE anything is persisted. Buildings/SOS
     * ownership registers are never fetched.
     */
    async fetchOwnershipArchive(ekatte: string): Promise<FetchedArchive> {
        const session = await this.openSession();
        const files = await this.listSettlementFiles(session, ekatte);
        const ownership = files.find(
            (f) =>
                !f.IsDirectory &&
                f.Name.trim().toLowerCase() === OWNERSHIP_LAND_PARCELS_NAME,
        );
        if (!ownership) {
            throw new CadastreOpenDataError(
                `settlement ${ekatte} has no "${OWNERSHIP_LAND_PARCELS_NAME}" archive`,
                'no_archive',
            );
        }
        const buffer = await this.download(session, ownership.Path);
        return {
            ekatte,
            buffer,
            sourcePath: ownership.Path,
            sourceDate: ownership.ModifiedUtc ?? ownership.Modified ?? new Date().toISOString(),
            sizeBytes: buffer.byteLength,
        };
    }
}

/**
 * The top of the КАИС tree is the 28 oblasti. A top-level listing with no
 * directory in it is a broken answer — an outage that still says 200 — and
 * walking it would end in `not_found`, which callers read as "КАИС has no such
 * settlement": the cadastre lookup caches that verdict for a day and reports
 * the settlement's ids as not found (#3307). So it is a `protocol` error.
 */
function assertListsOblasti(entries: KaisEntry[]): KaisEntry[] {
    if (!listsDirectories(entries)) {
        throw new CadastreOpenDataError('the КАИС index lists no oblasti', 'protocol');
    }
    return entries;
}

/** Whether a directory listing holds at least one directory. */
function listsDirectories(entries: readonly KaisEntry[]): boolean {
    return entries.some((e) => e.IsDirectory);
}

/** Concatenate Set-Cookie name=value pairs into a Cookie header value. */
function extractCookies(res: Response): string {
    const headers = res.headers as Headers & { getSetCookie?: () => string[] };
    const list = typeof headers.getSetCookie === 'function'
        ? headers.getSetCookie()
        : (res.headers.get('set-cookie') ? [res.headers.get('set-cookie') as string] : []);
    return list
        .map((c) => c.split(';')[0])
        .filter(Boolean)
        .join('; ');
}

/** Scrape the hidden `__RequestVerificationToken` value from the landing HTML. */
function extractToken(html: string): string | null {
    const m = /name="__RequestVerificationToken"[^>]*value="([^"]+)"/.exec(html)
        ?? /value="([^"]+)"[^>]*name="__RequestVerificationToken"/.exec(html);
    return m ? m[1] : null;
}
