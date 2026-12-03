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
 * ## The portal rate-limits, so every request is PACED (#3333)
 *
 * Measured 2026-12-03, from production and from a developer Mac alike: the
 * portal answers 403 to a burst of reads — read #56 of an unpaced walk, 1.6 s
 * in — and then refuses the address outright for a while. An unpaced walk
 * from the top of the tree to a settlement takes dozens to hundreds of reads,
 * so most settlements could never be reached. Two consequences:
 *   - every request waits for its slot (`READ_INTERVAL_MS` apart, shared by
 *     every client in the process, so concurrent jobs do not add up), and a
 *     403/429 is `rate_limited` — a signal to back off, never retried here;
 *   - a settlement's folder comes from the folder map (`folders`), built once
 *     by `walkSettlementFolders` and refreshed rarely, so a lookup or import
 *     is one folder read and one download instead of a walk. No header is
 *     dressed up to look like a browser: we stay under the portal's limit.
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
/**
 * Minimum gap between two requests to the portal, per process (#3333). The
 * portal refused an unpaced burst at its 56th read within 1.6 s; one request
 * every two seconds is far below that, and the whole folder map (~300 reads)
 * still builds in about ten minutes.
 */
export const READ_INTERVAL_MS = 2000;

/** The next free request slot, shared by every client in this process. */
let nextSlotAt = 0;

/** Test hook: forget the shared slot so one test's pacing never delays another's. */
export function resetPortalPacingForTests(): void {
    nextSlotAt = 0;
}

/**
 * Where a settlement's folder is, without walking the portal (#3333). The
 * production source is the `CadastreSettlementFolder` map
 * (`app-layer/jobs/cadastre-folder-map.ts`).
 */
export interface SettlementFolderSource {
    /** The settlement folder's КАИС `Path`, or null when the map has no such ЕКАТТЕ. */
    find(ekatte: string): Promise<string | null>;
    /** Whether the map was built by a COMPLETE walk, so a missing ЕКАТТЕ is truly absent. */
    isComplete(): Promise<boolean>;
}

/** One settlement folder seen while walking a commune: `гр./с. <name> (<ЕКАТТЕ>)`. */
export interface SettlementFolder {
    ekatte: string;
    name: string;
    path: string;
}

/** What a folder-map walk did. */
export interface FolderWalkResult {
    /** Communes listed by this walk. */
    communes: number;
    /** Communes skipped because the map already had them fresh. */
    skipped: number;
    /** Listings on the way that held no directory: the walk is not complete. */
    emptyListings: number;
}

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
    /** Gap between requests, ms (`READ_INTERVAL_MS`). Tests pass 0. */
    readIntervalMs?: number;
    /** Injected wait for tests. Defaults to a timer. */
    sleep?: (ms: number) => Promise<void>;
    /**
     * The folder map. With it, a settlement is one folder read; without it
     * (tests, a portal check) the client walks the tree, paced.
     */
    folders?: SettlementFolderSource;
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
 * - `rate_limited` — the portal answered 403 or 429: it is refusing the pace
 *   (#3333). Back off; never read as "no such settlement".
 * - `map_pending` — the folder map is not complete yet and does not have this
 *   ЕКАТТЕ: build the map, then ask again. Not an answer about КАИС.
 */
export type CadastreOpenDataErrorCode =
    | 'http'
    | 'not_found'
    | 'no_archive'
    | 'too_large'
    | 'walk_budget'
    | 'protocol'
    | 'rate_limited'
    | 'map_pending';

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
    private readonly readIntervalMs: number;
    private readonly sleep: (ms: number) => Promise<void>;
    private readonly folders: SettlementFolderSource | undefined;

    constructor(opts: CadastreOpenDataOptions) {
        if (!opts.baseUrl) throw new CadastreOpenDataError('baseUrl is required', 'protocol');
        this.baseUrl = opts.baseUrl.replace(/\/$/, '');
        this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
        this.maxArchiveBytes = opts.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES;
        this.maxWalkNodes = opts.maxWalkNodes ?? DEFAULT_MAX_WALK_NODES;
        this.fetchImpl = opts.fetchImpl ?? fetch;
        this.readIntervalMs = opts.readIntervalMs ?? READ_INTERVAL_MS;
        this.sleep = opts.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
        this.folders = opts.folders;
    }

    /**
     * Wait for this request's slot. Slots are handed out in call order, so
     * concurrent callers in the process queue behind each other instead of
     * bursting together.
     */
    private async pace(): Promise<void> {
        if (this.readIntervalMs <= 0) return;
        const now = Date.now();
        const slot = Math.max(now, nextSlotAt);
        nextSlotAt = slot + this.readIntervalMs;
        if (slot > now) await this.sleep(slot - now);
    }

    /** A non-2xx answer as the error a caller can act on. */
    private static refusal(what: string, status: number): CadastreOpenDataError {
        return status === 403 || status === 429
            ? new CadastreOpenDataError(`OpenData ${what} returned ${status} (rate limited)`, 'rate_limited')
            : new CadastreOpenDataError(`OpenData ${what} returned ${status}`, 'http');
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
        await this.pace();
        return this.withTimeout(async (signal) => {
            const res = await this.fetchImpl(`${this.baseUrl}/bg/OpenData`, {
                method: 'GET',
                headers: { Accept: 'text/html' },
                signal,
            });
            if (!res.ok) {
                throw CadastreOpenDataClient.refusal('landing', res.status);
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
        await this.pace();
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
                throw CadastreOpenDataClient.refusal(`Read(${target})`, res.status);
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
        await this.pace();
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
                throw CadastreOpenDataClient.refusal('Download', res.status);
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
    private async listSettlementFiles(ekatte: string): Promise<{ session: Session; files: KaisEntry[] }> {
        // The map is asked BEFORE a session is opened: a lookup waiting on an
        // unbuilt map must cost the portal nothing, since it is asked again
        // every few seconds while the map is built (#3333).
        const mapped = await this.mappedFolder(ekatte);
        const session = await this.openSession();
        const files = mapped !== null ? await this.read(session, mapped) : await this.walkToSettlement(session, ekatte);
        return { session, files };
    }

    /**
     * The settlement's folder from the map, or `null` when this client has no
     * map (and so walks). Throws `not_found` when a COMPLETE map lacks the
     * ЕКАТТЕ, and `map_pending` while an incomplete one does.
     */
    private async mappedFolder(ekatte: string): Promise<string | null> {
        if (!this.folders) return null;
        const path = await this.folders.find(ekatte);
        if (path !== null) return path;
        if (await this.folders.isComplete()) {
            // The map is a COMPLETE walk (`walkSettlementFolders` with no
            // empty listing), so a missing ЕКАТТЕ is not published.
            throw new CadastreOpenDataError(`ЕКАТТЕ ${ekatte} is not in the КАИС folder map`, 'not_found');
        }
        throw new CadastreOpenDataError(
            `the КАИС folder map is not complete and has no ЕКАТТЕ ${ekatte} yet`,
            'map_pending',
        );
    }

    /**
     * Walk the tree to one settlement, paced. Only without a folder map: with
     * one, a settlement is a single read (#3333).
     */
    private async walkToSettlement(session: Session, ekatte: string): Promise<KaisEntry[]> {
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
     * Build the folder map (#3333): list every commune, paced, and hand each
     * commune's settlement folders to `onCommune`. A commune `skipCommune`
     * answers true for (already fresh in the map) is not read, so a walk the
     * portal cut short resumes where it stopped. Throws `rate_limited` on a
     * 403/429; the caller backs off and calls again.
     */
    async walkSettlementFolders(opts: {
        skipCommune: (communePath: string) => Promise<boolean>;
        onCommune: (communePath: string, settlements: SettlementFolder[]) => Promise<void>;
    }): Promise<FolderWalkResult> {
        const session = await this.openSession();
        const result: FolderWalkResult = { communes: 0, skipped: 0, emptyListings: 0 };
        let nodes = 0;
        const counted = async (target: string): Promise<KaisEntry[]> => {
            if (++nodes > this.maxWalkNodes) {
                throw new CadastreOpenDataError(`walk exceeded ${this.maxWalkNodes} nodes`, 'walk_budget');
            }
            return this.read(session, target);
        };
        const oblasti = assertListsOblasti(await counted(''));
        for (const oblast of oblasti) {
            if (!oblast.IsDirectory) continue;
            const obshtini = await counted(oblast.Path);
            if (!listsDirectories(obshtini)) {
                result.emptyListings++;
                continue;
            }
            for (const obshtina of obshtini) {
                if (!obshtina.IsDirectory) continue;
                if (await opts.skipCommune(obshtina.Path)) {
                    result.skipped++;
                    continue;
                }
                const listing = await counted(obshtina.Path);
                const settlements = listing.flatMap((entry) => {
                    const folder = settlementFolder(entry);
                    return folder ? [folder] : [];
                });
                if (settlements.length === 0) {
                    result.emptyListings++;
                    continue;
                }
                await opts.onCommune(obshtina.Path, settlements);
                result.communes++;
            }
        }
        return result;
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
        const { session, files } = await this.listSettlementFiles(ekatte);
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
        const { session, files } = await this.listSettlementFiles(ekatte);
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

/** `гр./с. <name> (<ЕКАТТЕ>)` → the settlement folder, or null for anything else. */
export function settlementFolder(entry: KaisEntry): SettlementFolder | null {
    if (!entry.IsDirectory) return null;
    const m = /^(.*?)\s*\((\d{5})\)\s*$/.exec(entry.Name);
    if (!m) return null;
    return { ekatte: m[2], name: m[1].trim(), path: entry.Path };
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
