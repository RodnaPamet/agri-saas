/**
 * The task library's read (#3656): the 50 standard tasks in rank order, each
 * in both languages from the real message catalogues, and no farm templates
 * yet.
 */
import { getTaskLibrary } from '@/app-layer/usecases/task-templates';
import { makeRequestContext } from '../helpers/make-context';

describe('getTaskLibrary', () => {
    it('serves the 50 standard tasks, ranked, in Bulgarian and English', async () => {
        const library = await getTaskLibrary(makeRequestContext('READER'));
        expect(library.own).toEqual([]);
        expect(library.standard).toHaveLength(50);
        expect(library.standard.map((t) => t.rank)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1));
        const spray = library.standard[0];
        expect(spray).toMatchObject({ key: 'SPRAY', farmTaskType: 'PEST_CONTROL', operationType: 'SPRAY' });
        expect(spray.title).toEqual({ bg: 'Пръскане', en: 'Spraying' });
        // Every title resolved — a missing key would come back as the key itself.
        for (const task of library.standard) {
            expect(task.title.bg).not.toContain('taskLibrary.');
            expect(task.title.en).not.toContain('taskLibrary.');
            expect(task.description.bg.length).toBeGreaterThan(0);
        }
    });
});
