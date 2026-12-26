/**
 * `farm-media-retention` deletes a file only when no row names it, so its list
 * of columns that name a file by id has to be the schema's own (#3806).
 */
import { Prisma } from '@prisma/client';

import { FILE_REFERENCES } from '@/app-layer/jobs/farm-media-retention';

/** A plain column with no relation is found by its name. */
const NAMES_A_FILE = /file(record)?id$/i;
/** Google's id for a copy in the farm's Drive, not one of our files. */
const NOT_OURS = new Set(['FarmDocument.driveFileId']);

it('names every column in the schema that points at a FileRecord', () => {
    const derived = new Set<string>();
    for (const model of Prisma.dmmf.datamodel.models) {
        for (const field of model.fields) {
            if (field.type === 'FileRecord') {
                for (const column of field.relationFromFields ?? []) derived.add(`${model.name}.${column}`);
            }
            if (field.kind === 'scalar' && NAMES_A_FILE.test(field.name)) derived.add(`${model.name}.${field.name}`);
        }
    }
    for (const other of NOT_OURS) expect(derived.delete(other)).toBe(true);
    // Both ways of being found are in use, so neither can stop matching quietly.
    expect([...derived]).toEqual(expect.arrayContaining(['LogEntryFile.fileRecordId', 'FarmMarker.photoFileRecordId']));
    expect([...derived].sort()).toEqual(FILE_REFERENCES.map(([m, c]) => `${m}.${c}`).sort());
});
