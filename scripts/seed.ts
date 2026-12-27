#!/usr/bin/env tsx
/**
 * Knowledge-base seeding — single operator-facing entrypoint.
 *
 * The production runtime image ships only `scripts/entrypoint.sh` — no
 * `tsx`, no source `scripts/` tree (devDependencies are pruned before
 * the runtime image is built; see the Dockerfile). Before this file
 * existed, `npm run rag:ingest`, `npm run import:knowledge`, and
 * `npm run rag:ingest:satellite` — all `tsx scripts/*.ts` — could NOT
 * run in production at all. This file is bundled by esbuild (see
 * `scripts/build-seed.mjs`, `npm run build:seed`) into a self-contained
 * `dist/seed.mjs`, the same mechanism `scripts/build-worker.mjs`
 * already uses for the BullMQ worker + scheduler — and the Dockerfile
 * ships `dist/` in the runtime image already, so this rides that
 * existing pipe.
 *
 * Deliberately ONE entrypoint with subcommands rather than three
 * separate bundles — an operator running this under pressure (a new
 * tenant, a content refresh) should not have to remember three
 * filenames.
 *
 * Usage:
 *   node dist/seed.mjs knowledge [--tenant <slug>]
 *   node dist/seed.mjs satellite
 *   node dist/seed.mjs corpus [--keyword-only]
 *   node dist/seed.mjs all [--tenant <slug>]
 *
 * Local dev (equivalent, via tsx — unchanged, still the fastest loop):
 *   npm run import:knowledge -- --tenant <slug>
 *   npm run rag:ingest:satellite
 *   npm run rag:ingest
 *
 * All three underlying steps are idempotent (skip-if-exists — see each
 * module's own doc comment), so re-running any subcommand, including
 * `all`, is always safe: it reports skips instead of creating duplicates.
 * `corpus` also applies edits: a passage changed in `scripts/rag/corpus.ts`
 * is rewritten and re-embedded, and one removed from it is deleted.
 *
 * `corpus` additionally requires a configured embeddings backend
 * (`AI_EMBED_BASE_URL` + `AI_EMBED_API_KEY`, or `AI_BASE_URL` as a
 * fallback — see `assertEmbeddingBackendConfigured` in
 * `scripts/rag/corpus.ts`) and FAILS LOUDLY, naming the missing env
 * var, when it is not configured — it never silently writes a chunk
 * with no usable embedding.
 * `--keyword-only` is the explicit way to ask for one (owner decision
 * 2026-12-18): the chunks are written without vectors, found by the
 * keyword branch only, and a later `corpus` run with a backend fills the
 * vectors in.
 *
 * See docs/implementation-notes/2026-08-10-production-seed-path.md and
 * the "Knowledge-base seeding" section of docs/deployment.md for the
 * operator runbook.
 */
import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { importKnowledge } from './import-knowledge';
import { ingestSatelliteGuide } from './rag/ingest-satellite-guide';
import { ingestGlobalCorpus, GLOBAL_CORPUS } from './rag/corpus';
import { seedChannels } from './channels/seed-channels';
import {
    seedLibraryBook,
    publishLibraryBook,
    unpublishLibraryBook,
} from './library/seed-library';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { parsePppRegisterText } from '../src/lib/agro/ppp-register-parse';
import { assertPlausible, writePppRegister } from '../src/lib/agro/ppp-register-write';
import { loadNitrateZones } from '../src/lib/regulatory/nitrate-zone-load';
import { loadOsmWater } from '../src/lib/regulatory/osm-water-load';

import { syncDemTiles } from '../src/lib/terrain/dem-tiles';

const SUBCOMMANDS = ['knowledge', 'satellite', 'corpus', 'channels', 'library', 'nitrate-zones', 'osm-water', 'dem-tiles', 'ppp-register', 'all'] as const;
type Subcommand = (typeof SUBCOMMANDS)[number];

function isSubcommand(v: string | undefined): v is Subcommand {
    return (SUBCOMMANDS as readonly string[]).includes(v ?? '');
}

function printUsage(): void {
    console.log(
        [
            'Usage: node dist/seed.mjs <subcommand> [options]',
            '',
            'Subcommands:',
            '  knowledge   Seed per-tenant growing-guide articles. Idempotent per (tenantId, slug).',
            '              Options: --tenant <slug>  (defaults to the oldest active tenant)',
            '  satellite   Seed the GLOBAL satellite-imagery guide. Idempotent (tenantId NULL, slug).',
            '  corpus      Seed the GLOBAL RAG corpus WITH embeddings. Idempotent on (source, sourceRef);',
            '              a passage corrected in the code is rewritten, a withdrawn one is deleted.',
            '              Requires AI_EMBED_BASE_URL + AI_EMBED_API_KEY (or AI_BASE_URL) — see',
            '              deploy/env.prod.example. Fails loudly, naming the missing var, if unset.',
            '              Options: --keyword-only  write it WITHOUT embeddings (no backend needed);',
            '                       a later run with a backend fills the vectors in.',
            '  channels    Seed the GLOBAL channel catalogue — 10 crop, 5 input, 28 oblast (P9.2).',
            '              Idempotent on `Channel.key`; a re-run updates NAMES only and leaves',
            '              memberCount, slowModeSeconds and archivedAt alone. Joins nobody.',
            '  library     Seed ONE book from a JSON file you supply (#2980). Idempotent on',
            '              `Book.slug`; chapters are replaced wholesale. Writes an UNPUBLISHED',
            '              book and never touches `publishedAt` on a re-run.',
            '              Options: --file <path>        write or update the book',
            '                       --publish <slug>     make it readable (a separate decision)',
            '                       --unpublish <slug>   take it back out of the library',
            '              Exactly one of the three. NOT part of `all`: there is no file to',
            '              default to, so including it would fail every `all` run.',
            '  nitrate-zones  Load the official nitrate vulnerable zone boundary (#3525) from',
            "              МОСВ's zipped shapefile, downloaded by hand from its nitrate-zone page.",
            '              Options: --file <path.zip>. Idempotent: the same file is a no-op. The',
            '              new boundary becomes current only once fully written. NOT part of `all`.',
            '  osm-water   Load OpenStreetMap surface water (ODbL) from Geofabrik\'s Bulgaria',
            '              extract, downloaded by hand. Reads only the two water layers.',
            '              Options: --file <path.zip>. Idempotent. NOT part of `all`.',
            '  dem-tiles   Fetch the Copernicus GLO-30 elevation tiles under every farm\'s fields',
            '              that are not loaded yet (slope, #3521). Idempotent. NOT part of `all`.',
            '  ppp-register  Load the БАБХ register of authorised products (#4037) from the file',
            '              `scripts/ppp-register-fetch.ts` writes. Without --live it reads the file, says',
            '              what is in it and changes nothing.',
            '              Options: --file <path.csv> [--live]. NOT part of `all`.',
            '  all         Run knowledge, then satellite, then corpus, then channels. Each step is',
            "              reported independently — one step's failure does not skip the others.",
            '              Exits non-zero if any step failed.',
            '',
            'Examples:',
            '  node dist/seed.mjs knowledge --tenant acme-farms',
            '  node dist/seed.mjs all',
            '  node dist/seed.mjs library --file /tmp/sun-tzu.json',
            '  node dist/seed.mjs library --publish sun-tzu-izkustvoto-na-voynata',
        ].join('\n'),
    );
}

interface StepResult {
    name: Exclude<Subcommand, 'all'>;
    ok: boolean;
    detail: string;
}

function describeError(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

function readTenantSlugArg(): string | undefined {
    const idx = process.argv.indexOf('--tenant');
    return idx >= 0 ? process.argv[idx + 1] : undefined;
}

/**
 * The nitrate-zone step (#3525). The file is supplied, never fetched: the
 * boundary is a legal fact an operator downloads deliberately, and a server
 * that re-fetched it would change every farm's answer without anybody looking.
 */
async function runNitrateZones(prisma: PrismaClient): Promise<StepResult> {
    const file = readArg('--file');
    if (!file) return { name: 'nitrate-zones', ok: false, detail: 'pass --file <path to the МОСВ zip>' };
    try {
        const res = await loadNitrateZones(prisma, readFileSync(file), undefined, (done, total) =>
            console.log(`[nitrate-zones] ${done}/${total} polygons`),
        );
        return {
            name: 'nitrate-zones',
            ok: true,
            detail: res.skipped
                ? `${res.orderRef}: this file is already current (${res.pieces} pieces) — nothing to do.`
                : `${res.orderRef}: ${res.zones} zones, ${res.polygons} polygons (${res.repaired} repaired), `
                  + `${res.pieces} pieces, ${res.areaKm2} km² — now current.`,
        };
    } catch (err) {
        return { name: 'nitrate-zones', ok: false, detail: describeError(err) };
    }
}

/**
 * The БАБХ register (#4037): supplied, never fetched here, and looked at before it
 * is live. A file with far fewer uses than the one in use is a cut one.
 */
async function runPppRegister(prisma: PrismaClient): Promise<StepResult> {
    const file = readArg('--file');
    const name = 'ppp-register' as const;
    if (!file) return { name, ok: false, detail: 'pass --file <path to the register csv>' };
    try {
        const parsed = parsePppRegisterText(readFileSync(file, 'utf8'));
        assertPlausible(parsed);
        const { entries } = parsed;
        const products = new Set(entries.map((e) => e.productName)).size;
        const withdrawn = entries.filter((e) => e.withdrawn).length;
        const before = await prisma.pppRegisterImport.findFirst({
            where: { completedAt: { not: null } }, orderBy: { importedAt: 'desc' }, select: { entryCount: true, importedAt: true },
        });
        const said = `${entries.length} uses of ${products} products, ${withdrawn} not active, crops ${entries.every((e) => e.crops) ? 'known' : 'ONLY IN PROSE'}; `
            + `in use now: ${before ? `${before.entryCount} of ${before.importedAt.toISOString().slice(0, 10)}` : 'none'}`;
        if (entries.length === 0) return { name, ok: false, detail: 'the file has no uses' };
        if (before && entries.length < before.entryCount / 2) return { name, ok: false, detail: `${said}. Under half of it: refused.` };
        if (!process.argv.includes('--live')) return { name, ok: true, detail: `${said}. Nothing changed; add --live to put it in use.` };
        await prisma.$transaction(
            (tx) => writePppRegister(tx, { parsed, sourceName: basename(file), importedById: 'operator' }),
            { timeout: 60_000, maxWait: 10_000 },
        );
        return { name, ok: true, detail: `${said}. Now in use.` };
    } catch (err) {
        return { name, ok: false, detail: describeError(err) };
    }
}

/** The OSM water step (#3521): supplied, never fetched — the nitrate-zones reason. */
async function runOsmWater(prisma: PrismaClient): Promise<StepResult> {
    const file = readArg('--file');
    if (!file) return { name: 'osm-water', ok: false, detail: 'pass --file <path to the Geofabrik zip>' };
    try {
        const res = await loadOsmWater(prisma, readFileSync(file), (done, total) =>
            console.log(`[osm-water] ${done}/${total} features`),
        );
        const asOf = res.dataAsOf ? res.dataAsOf.toISOString().slice(0, 10) : 'unknown date';
        return {
            name: 'osm-water',
            ok: true,
            detail: res.skipped
                ? `this extract is already current (${res.features} features) — nothing to do.`
                : `${res.features} features (${res.leftOut} of other kinds left out), data as of ${asOf} — now current.`,
        };
    } catch (err) {
        return { name: 'osm-water', ok: false, detail: describeError(err) };
    }
}

/**
 * The elevation step (#3521): fetches only tiles under farms' fields, from the
 * public Copernicus bucket. Run again after farms add fields elsewhere.
 */
async function runDemTiles(prisma: PrismaClient): Promise<StepResult> {
    try {
        const res = await syncDemTiles(
            prisma,
            async (url) => {
                const r = await fetch(url);
                return { status: r.status, bytes: r.ok ? Buffer.from(await r.arrayBuffer()) : null };
            },
            (key, outcome) => console.log(`[dem-tiles] ${key}: ${outcome}`),
        );
        return {
            name: 'dem-tiles',
            ok: true,
            detail: `${res.needed} tile(s) under fields: ${res.loaded.length} loaded, `
                + `${res.alreadyLoaded} already held, ${res.absent.length} with no elevation (sea).`,
        };
    } catch (err) {
        return { name: 'dem-tiles', ok: false, detail: describeError(err) };
    }
}

function readArg(flag: string): string | undefined {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 ? process.argv[idx + 1] : undefined;
}

/**
 * The library step — see `scripts/library/seed-library.ts` for why the text is
 * a FILE and why publishing is a separate verb.
 *
 * EXACTLY ONE of the three flags, refused rather than resolved by precedence:
 * an operator who typed `--file x --publish y` meant something, and guessing
 * which half to honour is how a text gets published before it was reviewed.
 */
async function runLibrary(prisma: PrismaClient): Promise<StepResult> {
    const file = readArg('--file');
    const publish = readArg('--publish');
    const unpublish = readArg('--unpublish');
    const given = [file, publish, unpublish].filter((v) => v !== undefined);

    try {
        if (given.length !== 1) {
            throw new Error(
                'pass exactly one of --file <path>, --publish <slug>, --unpublish <slug>'
                + ` (got ${given.length})`,
            );
        }
        if (file !== undefined) {
            const res = await seedLibraryBook(prisma, file);
            return {
                name: 'library',
                ok: true,
                detail:
                    `${res.slug}: ${res.created ? 'created' : 'updated'}, `
                    + `${res.chapters} chapter(s), version ${res.version}, `
                    // The reading an operator actually needs: a book nobody can
                    // see is the EXPECTED state here, and saying so is what
                    // stops it being read as a failed seed.
                    + `${res.published ? 'PUBLISHED' : 'not published (use --publish)'}.`,
            };
        }
        if (publish !== undefined) {
            const res = await publishLibraryBook(prisma, publish);
            return {
                name: 'library',
                ok: true,
                detail: res.alreadyPublished
                    ? `${res.slug}: already published at ${res.publishedAt.toISOString()}.`
                    : `${res.slug}: published at ${res.publishedAt.toISOString()}.`,
            };
        }
        const res = await unpublishLibraryBook(prisma, unpublish as string);
        return {
            name: 'library',
            ok: true,
            detail: res.wasPublished
                ? `${res.slug}: taken out of the library.`
                : `${res.slug}: was not published.`,
        };
    } catch (err) {
        return { name: 'library', ok: false, detail: describeError(err) };
    }
}

async function runKnowledge(prisma: PrismaClient): Promise<StepResult> {
    try {
        const res = await importKnowledge(prisma, { tenantSlug: readTenantSlugArg() });
        return {
            name: 'knowledge',
            ok: true,
            detail: `tenant ${res.tenantId}: ${res.created} created, ${res.skipped} already present.`,
        };
    } catch (err) {
        return { name: 'knowledge', ok: false, detail: describeError(err) };
    }
}

async function runSatellite(prisma: PrismaClient): Promise<StepResult> {
    try {
        const res = await ingestSatelliteGuide(prisma);
        return {
            name: 'satellite',
            ok: true,
            detail: `GLOBAL: ${res.created} created, ${res.skipped} already present.`,
        };
    } catch (err) {
        return { name: 'satellite', ok: false, detail: describeError(err) };
    }
}

async function runChannels(prisma: PrismaClient): Promise<StepResult> {
    try {
        const res = await seedChannels(prisma);
        return {
            name: 'channels',
            ok: true,
            detail:
                `GLOBAL: ${res.created} created, ${res.updated} already present `
                + `(${res.total} in the catalogue).`,
        };
    } catch (err) {
        return { name: 'channels', ok: false, detail: describeError(err) };
    }
}

async function runCorpus(prisma: PrismaClient, opts: { keywordOnly?: boolean } = {}): Promise<StepResult> {
    try {
        const res = await ingestGlobalCorpus(prisma, GLOBAL_CORPUS, {
            keywordOnly: opts.keywordOnly,
            complete: true,
        });
        const kept = `${res.skipped} already present (${res.updated} corrected), ${res.removed} withdrawn`;
        return {
            name: 'corpus',
            ok: true,
            detail: res.embedded
                ? `GLOBAL: ${res.created} created, ${kept}, `
                  + `${res.backfilled} embedded that had no vector.`
                : `GLOBAL: ${res.created} created WITHOUT embeddings (--keyword-only), `
                  + `${kept}. Retrieval finds them by keyword only until `
                  + '`corpus` runs again with an embeddings backend, which fills the vectors in.',
        };
    } catch (err) {
        return { name: 'corpus', ok: false, detail: describeError(err) };
    }
}

function printResult(res: StepResult): void {
    if (res.ok) {
        console.log(`[${res.name}] OK — ${res.detail}`);
    } else {
        console.error(`[${res.name}] FAILED — ${res.detail}`);
    }
}

async function main(): Promise<number> {
    const cmd = process.argv[2];

    if (cmd === '--help' || cmd === '-h') {
        printUsage();
        return 0;
    }
    if (!isSubcommand(cmd)) {
        printUsage();
        return 1;
    }

    const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
    const prisma = new PrismaClient({ adapter });
    try {
        const results: StepResult[] =
            cmd === 'knowledge'
                ? [await runKnowledge(prisma)]
                : cmd === 'satellite'
                  ? [await runSatellite(prisma)]
                  : cmd === 'corpus'
                    ? [await runCorpus(prisma, { keywordOnly: process.argv.includes('--keyword-only') })]
                    : cmd === 'channels'
                      ? [await runChannels(prisma)]
                      : cmd === 'library'
                        ? [await runLibrary(prisma)]
                        : cmd === 'nitrate-zones'
                          ? [await runNitrateZones(prisma)]
                          : cmd === 'osm-water'
                            ? [await runOsmWater(prisma)]
                          : cmd === 'dem-tiles'
                            ? [await runDemTiles(prisma)]
                          : cmd === 'ppp-register'
                            ? [await runPppRegister(prisma)]
                            : [
                              await runKnowledge(prisma),
                              await runSatellite(prisma),
                              await runCorpus(prisma),
                              // `channels` is in `all` — it is idempotent, needs
                              // no tenant and no embeddings backend, so there is
                              // no deployment where running it is wrong. The
                              // corpus step, by contrast, fails loudly without
                              // `AI_EMBED_BASE_URL`.
                              await runChannels(prisma),
                              // `library` is deliberately NOT here. It needs a
                              // FILE the operator supplies — the text is not in
                              // this repository, because a commit to a public
                              // repo IS publication — so there is nothing for
                              // `all` to default to and including it would fail
                              // every `all` run. That is the opposite of
                              // `channels`, which is self-contained.
                            ];

        results.forEach(printResult);

        const failed = results.filter((r) => !r.ok);
        if (failed.length > 0) {
            console.error(`\n${failed.length}/${results.length} step(s) failed.`);
            return 1;
        }
        console.log(`\n${results.length}/${results.length} step(s) OK.`);
        return 0;
    } finally {
        await prisma.$disconnect();
    }
}

main()
    .then((code) => process.exit(code))
    .catch((err) => {
        console.error('Seed failed:', describeError(err));
        process.exit(1);
    });
