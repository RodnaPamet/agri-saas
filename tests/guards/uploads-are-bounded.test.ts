/**
 * Every path that stores a file is bounded: by request, by farm, and by what
 * it leaves behind when it fails.
 *
 *   §1 each file-accepting route declares an upload budget by name. The
 *      default 60/min tier is sized for small JSON writes.
 *   §2 every `FileRecord` is minted under the farm's storage ceiling.
 *   §3 every caller that mints one deletes the object when the write fails.
 *   §4 media on a message or a post, which has no `FileRecord`, does both
 *      against the person's ceiling.
 *
 * Source-reading, so it proves the wiring and nothing about behaviour. The
 * ceiling, the lock and the clean-up are EXECUTED against Postgres in
 * `tests/integration/tenant-storage-quota.test.ts`.
 */
import * as fs from 'fs';
import * as path from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';
import { fileAcceptingRoutes } from '../helpers/file-accepting-routes';

const ROOT = path.resolve(__dirname, '../..');
const rel = (f: string) => path.relative(ROOT, f).split(path.sep).join('/');
const code = (f: string) => blankNonCode(fs.readFileSync(f, 'utf-8'));

/** Presets that budget an upload. A new one is a line here, on purpose. */
const BUDGET =
    /config:\s*(UPLOAD_LIMIT|EVIDENCE_IMPORT_LIMIT|SOCIAL_MEDIA_UPLOAD_LIMIT|PHOTO_HINT_LIMIT|INVOICE_SCAN_LIMIT|FILE_KIND_LIMIT|DELIVERY_NOTE_LIMIT|SOIL_REPORT_LIMIT)\b/;
const REPOSITORY = 'src/app-layer/repositories/FileRepository.ts';
const MINTS = /FileRepository\.createPending\s*\(/;
const RAW_CREATE = /\bfileRecord\.create(?:Many)?\s*\(/;

describe('§1 each file-accepting route declares an upload budget', () => {
    const routes = fileAcceptingRoutes();

    it('finds the routes, and the matcher can tell a budget from its absence', () => {
        console.log(`[upload-budget-routes] ${routes.length} file-accepting route(s)`);
        expect(routes.length).toBeGreaterThanOrEqual(14);
        expect('{ rateLimit: { config: UPLOAD_LIMIT, scope: \'x\' } }').toMatch(BUDGET);
        expect('{ rateLimit: { scope: \'x\' } }').not.toMatch(BUDGET);
        expect('{ rateLimit: { config: API_MUTATION_LIMIT } }').not.toMatch(BUDGET);
    });

    it.each(routes.map(rel))('%s', (file) => {
        expect(code(path.join(ROOT, file))).toMatch(BUDGET);
    });
});

describe('§2 and §3 every FileRecord is counted, and its object cleaned up', () => {
    // Explicit `skipDirs`: the default list also drops `coverage` and `dist`,
    // which are ordinary directory names under `src`.
    const files = collectSourceFiles({ roots: ['src'], skipDirs: ['node_modules'], floor: 1000 });
    const minters = files.filter((f) => MINTS.test(code(f)) && rel(f) !== REPOSITORY);
    const rawCreators = files.filter((f) => RAW_CREATE.test(code(f)));

    it('finds both populations', () => {
        console.log(`[file-record-minters] ${minters.length} caller(s), ${rawCreators.length} direct create(s)`);
        expect(minters.length).toBeGreaterThanOrEqual(9);
        expect(rawCreators.map(rel)).toContain(REPOSITORY);
    });

    it.each(rawCreators.map(rel))('%s reserves storage for the row it creates', (file) => {
        expect(code(path.join(ROOT, file))).toMatch(/\breserveTenantStorage\s*\(/);
    });

    it.each([...new Set([...minters, ...rawCreators])].map(rel).filter((f) => f !== REPOSITORY))(
        '%s deletes the stored object when the write fails',
        (file) => {
            expect(code(path.join(ROOT, file))).toMatch(/\brecordingStoredObjects\s*\(/);
        },
    );
});

describe('§4 a message or post that stores an object is held to the person\'s ceiling', () => {
    const STORES = /\battachmentBytes:\s*[\w.]*\bsizeBytes\b/;
    const files = collectSourceFiles({ roots: ['src'], skipDirs: ['node_modules'], floor: 1000 })
        .filter((f) => STORES.test(code(f)));

    it('finds them', () => {
        console.log(`[chat-media-writers] ${files.length} writer(s)`);
        expect(files.length).toBeGreaterThanOrEqual(2);
    });

    it.each(files.map(rel))('%s', (file) => {
        const source = code(path.join(ROOT, file));
        expect(source).toMatch(/\breserveChatMedia\s*\(/);
        expect(source).toMatch(/\brecordingChatMedia\s*\(/);
    });
});
