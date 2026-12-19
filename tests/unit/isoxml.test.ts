/**
 * The ISOXML TASKDATA writer (#3540 step 7): parses as XML, version 4, one
 * partfield per parcel with its boundary (type 1), its shut-off zones (type 11,
 * BufferZone) and its AB line (GGP › GPN type 1 › LSG 5 › PNT 6 and 7), lat
 * in C and lon in D, and names escaped and cut to 32 characters.
 */
import { XMLParser } from 'fast-xml-parser';
import { writeTaskData } from '@/lib/spatial/isoxml';

const square: Array<[number, number]> = [[24.6, 43.4], [24.6, 43.41], [24.61, 43.41], [24.61, 43.4], [24.6, 43.4]];
const hole: Array<[number, number]> = [[24.602, 43.402], [24.604, 43.402], [24.604, 43.404], [24.602, 43.402]];
const strip: Array<[number, number]> = [[24.609, 43.4], [24.609, 43.41], [24.61, 43.41], [24.61, 43.4], [24.609, 43.4]];

const parse = (xml: string) =>
    new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '', isArray: (n) => ['PFD', 'PLN', 'LSG', 'PNT', 'GGP', 'GPN'].includes(n) }).parse(xml);

describe('writeTaskData', () => {
    const xml = writeTaskData({
        partfields: [
            {
                name: 'Нива «Под село» & <нова> с много дълго име над тридесет и два знака',
                areaM2: 1_234_567.4,
                boundary: [[square, hole]],
                zones: [{ designator: 'Без торене и препарати (10 м)', polygons: [[strip]] }],
                abLines: [
                    { name: 'AB по ръба 1', a: [24.6, 43.4], b: [24.6, 43.41] },
                    { name: 'AB по хоризонтала 1', a: [24.6, 43.405], b: [24.61, 43.405] },
                ],
            },
            { name: 'Втора', areaM2: 10, boundary: [[square]], zones: [], abLines: [] },
        ],
    });
    const doc = parse(xml).ISO11783_TaskData;

    it('is version 4 from Agrent', () => {
        expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
        expect(doc).toMatchObject({ VersionMajor: '4', VersionMinor: '2', ManagementSoftwareManufacturer: 'Agrent', DataTransferOrigin: '1' });
    });

    it('one partfield per parcel, with its area in m² and a safe name', () => {
        expect(doc.PFD).toHaveLength(2);
        expect(doc.PFD[0]).toMatchObject({ A: 'PFD1', D: '1234567' });
        // Escaped, and no more than 32 characters once unescaped.
        expect([...doc.PFD[0].C].length).toBeLessThanOrEqual(32);
        expect(doc.PFD[0].C.startsWith('Нива «Под село» & <нова>')).toBe(true);
    });

    it('the boundary is type 1 with its hole; the zone is type 11; latitude in C, longitude in D', () => {
        const [boundary, zone] = doc.PFD[0].PLN;
        expect(boundary.A).toBe('1');
        expect(boundary.LSG.map((l: { A: string }) => l.A)).toEqual(['1', '2']);
        expect(boundary.LSG[0].PNT[0]).toMatchObject({ A: '2', C: '43.400000000', D: '24.600000000' });
        expect(zone).toMatchObject({ A: '11', B: 'Без торене и препарати (10 м)' });
        expect(new Set(doc.PFD[0].PLN.map((p: { E: string }) => p.E)).size).toBe(2);
    });

    it('each AB line is its own guidance pattern of type AB, in one group per parcel', () => {
        expect(doc.PFD[0].GGP).toHaveLength(1);
        expect(doc.PFD[0].GGP[0].GPN.map((g: { B: string }) => g.B)).toEqual(['AB по ръба 1', 'AB по хоризонтала 1']);
        const gpn = doc.PFD[0].GGP[0].GPN[0];
        expect(gpn.C).toBe('1');
        expect(gpn.LSG[0].A).toBe('5');
        expect(gpn.LSG[0].PNT.map((p: { A: string; C: string }) => [p.A, p.C])).toEqual([['6', '43.400000000'], ['7', '43.410000000']]);
        expect(doc.PFD[1].GGP).toBeUndefined();
    });
});
