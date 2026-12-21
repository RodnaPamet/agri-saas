/**
 * The task library's 50 standard tasks (#3656): the count and order the
 * owner approved, each typed by the farm-task-type catalogue, and each with
 * its words in both languages.
 */
import { STANDARD_TASKS } from '@/lib/agriculture/standard-tasks';
import { isFarmTaskType } from '@/lib/agriculture/farm-task-types';
import { readCatalogue } from '../helpers/catalogue';

describe('the standard tasks', () => {
    it('are the 50 the owner approved, most used first', () => {
        expect(STANDARD_TASKS).toHaveLength(50);
        expect(new Set(STANDARD_TASKS.map((t) => t.key)).size).toBe(50);
        // The ranking's ends, as approved (2026-12-21).
        expect(STANDARD_TASKS.slice(0, 3).map((t) => t.key)).toEqual(['SPRAY', 'SPRAYER_WASH', 'CROP_SCOUTING']);
        expect(STANDARD_TASKS[49].key).toBe('MOT_INSPECTION');
    });

    it('each names a farm-task type, and the field operations their kind', () => {
        for (const task of STANDARD_TASKS) expect(isFarmTaskType(task.farmTaskType)).toBe(true);
        const ops = Object.fromEntries(STANDARD_TASKS.map((t) => [t.key, t.operationType]));
        expect(ops.SPRAY).toBe('SPRAY');
        expect(ops.FERTILIZE).toBe('FERTILIZE');
        expect(ops.SOWING).toBe('SEED');
        expect(ops.HARVEST).toBeNull();
    });

    it.each(['bg', 'en'] as const)('each has a title and a description in %s', (locale) => {
        const library = readCatalogue(locale).taskLibrary;
        const words_ = library.standardTasks as Record<string, { title?: string; description?: string } | undefined>;
        for (const task of STANDARD_TASKS) {
            const words = words_[task.key];
            expect(words?.title?.length ?? 0).toBeGreaterThan(0);
            expect(words?.description?.length ?? 0).toBeGreaterThan(0);
        }
        expect(Object.keys(library.standardTasks)).toHaveLength(50);
    });
});
