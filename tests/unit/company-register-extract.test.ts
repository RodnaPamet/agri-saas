/**
 * From the register's daily files to the file our server imports (OD21, #3862).
 *
 * The register's files list people. What is asserted throughout is that no
 * person's name comes out, whatever the file says, and that a name that does
 * come out is the company's latest.
 *
 * The XML follows the sample in github.com/governmentbg/brra-opendata. Every
 * company and person here is made up.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import { companyDisplayName, mayKeepCompany, NAMEABLE_LEGAL_FORMS } from '@/lib/company-register/format';
import { extractCompanies } from '../../scripts/company-register/extract';
import { madeUpEiks } from '../helpers/eik';

const [A, B, C, D, E, F] = madeUpEiks(6);
const PERSON = 'ИМЕНКО ИЗМИСЛЕНОВ';

let dir: string;
let out: string;
beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'company-register-'));
    out = join(dir, 'companies.ndjson.gz');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const deed = (eik: string, form: string, name: string, status = 'N', attr = 'CompanyName') =>
    `<Deed DeedStatus="${status}" ${attr}="${name}" GUID="g" UIC="${eik}" LegalForm="${form}" xmlns="http://www.registryagency.bg/schemas/deedv2">
       <SubDeed SubUIC="${eik}" SubUICType="MainCircumstances">
         <Managers xmlns="http://www.registryagency.bg/schemas/deedv2/Fields" FieldOperation="Add">
           <Manager><Person><Indent>abc</Indent><Name>${PERSON}</Name></Person></Manager>
         </Managers>
       </SubDeed>
     </Deed>`;

let id = 0;
function day(createDate: string, deeds: string, { gz = false, name = `f${id}`, message = `m${id}` } = {}) {
    id += 1;
    const xml = `\uFEFF<?xml version="1.0" encoding="utf-8"?>
<Message xmlns="http://www.registryagency.bg/schemas/envelopev2"><Header><MessageDetails>
<CreateDate>${createDate}</CreateDate><Creator>registryAgency</Creator><ID>${message}</ID></MessageDetails>
<SenderDetails><Name>Export</Name></SenderDetails></Header><Body><Deeds>${deeds}<Deed /></Deeds></Body></Message>`;
    writeFileSync(join(dir, `${name}.xml${gz ? '.gz' : ''}`), gz ? gzipSync(xml) : xml);
}

const read = () => gunzipSync(readFileSync(out)).toString('utf8').trim().split('\n').map((l) => JSON.parse(l));
const companies = () => Object.fromEntries(read().slice(1, -1).map(([eik, ...rest]) => [eik, rest]));

describe('what comes out', () => {
    it('is number, name, form, status and date, and no person', async () => {
        day('2026-11-17T23:10:00+02:00', [
            deed(A, 'EOOD', '&quot;ПРИМЕР  АГРО&quot; &amp; КО'),
            deed(B, 'ET', PERSON),
            deed(C, 'SD', `${PERSON} И СИЕ`),
            deed(D, 'NEW_FORM', PERSON),
            deed(E, '', PERSON),
            deed(F, 'OOD', `ЕТ &quot;${PERSON}&quot;`),
            deed(`${A}0001`, 'EOOD', PERSON),
            deed('123456789', 'EOOD', PERSON),
        ].join(''));
        const report = await extractCompanies(dir, out);

        expect(companies()).toEqual({ [A]: ['"ПРИМЕР АГРО" & КО', 'EOOD', 'N', '2026-11-17'] });
        expect(report).toMatchObject({ files: 1, companies: 1, leftOut: 7, from: '2026-11-17', through: '2026-11-17' });
        expect(Object.fromEntries(report.leftOutByForm)).toEqual({ EOOD: 2, ET: 1, SD: 1, NEW_FORM: 1, '(none)': 1, OOD: 1 });
        const text = gunzipSync(readFileSync(out)).toString('utf8');
        expect(text).not.toContain('ИЗМИСЛЕНОВ');
        // Not even the numbers of those left out.
        for (const eik of [B, C, D, E, F]) expect(text).not.toContain(eik);
        expect(existsSync(`${out}.partial`)).toBe(false);
    });

    it('counts what it left out by code, and never repeats a name found in the code’s place', async () => {
        day('2025-01-02T00:05:00+02:00', deed(A, 'ET', PERSON) + deed(B, 'ET', PERSON) + deed(C, PERSON, 'ФИРМА') + deed(D, 'eood', 'ФИРМА'));
        const { leftOutByForm } = await extractCompanies(dir, out);
        expect(leftOutByForm).toEqual([['ET', 2], ['(not a code)', 1], ['eood', 1]]);
    });

    it('is the latest state, by the header and not by the file’s name', async () => {
        day('2026-01-02T00:05:00+02:00', deed(A, 'EOOD', 'НОВО ИМЕ', 'C', 'CompanyNAme'), { name: 'a-first', gz: true });
        day('2025-01-02T00:05:00+02:00', deed(A, 'OOD', 'СТАРО ИМЕ'), { name: 'z-last' });
        expect(await extractCompanies(dir, out)).toMatchObject({
            files: 2, from: '2025-01-02', gaps: [['2025-01-02', '2026-01-02']],
        });
        expect(companies()).toEqual({ [A]: ['НОВО ИМЕ', 'EOOD', 'C', '2026-01-02'] });
    });

    it('drops a company that later became a form named after a person', async () => {
        day('2025-01-02T00:05:00+02:00', deed(A, 'EOOD', 'БИВША ФИРМА') + deed(B, 'EOOD', 'ОСТАВА'));
        day('2025-01-03T00:05:00+02:00', deed(A, 'ET', PERSON));
        await extractCompanies(dir, out);
        expect(Object.keys(companies())).toEqual([B]);
    });

    it('takes a new name only from a record that states its form', async () => {
        day('2025-01-02T00:05:00+02:00', deed(A, 'EOOD', 'ФИРМА') + deed(B, 'EOOD', 'ДРУГА') + deed(C, 'EOOD', 'ТРЕТА'));
        day('2025-01-03T00:05:00+02:00', deed(A, '', PERSON) + deed(B, '', '', 'L') + deed(C, 'OOD', ''));
        await extractCompanies(dir, out);
        expect(companies()).toEqual({
            [B]: ['ДРУГА', 'EOOD', 'L', '2025-01-03'], [C]: ['ТРЕТА', 'OOD', 'N', '2025-01-03'],
        });
    });

    it('says which files it did not read', async () => {
        day('2025-01-02T00:05:00+02:00', deed(A, 'EOOD', 'ФИРМА'));
        writeFileSync(join(dir, 'more.zip'), 'zip');
        expect((await extractCompanies(dir, out)).ignored).toEqual(['more.zip']);
    });

    it('reads a message published twice once', async () => {
        day('2025-01-02T00:05:00+02:00', deed(A, 'EOOD', 'ФИРМА'), { message: 'same' });
        day('2025-01-02T00:05:00+02:00', deed(A, 'EOOD', 'ФИРМА'), { message: 'same' });
        expect(await extractCompanies(dir, out)).toMatchObject({ files: 1, repeated: 1 });
    });
});

describe('a file it cannot read stops it, and the earlier result stays', () => {
    it.each([
        ['a web page saved by mistake', `<html><body>${PERSON}</body></html>`],
        ['a file cut short', `<Message><Header><MessageDetails><CreateDate>2026-01-01T00:00:00Z</CreateDate></MessageDetails></Header><Body><Deeds>${deed(A, 'EOOD', PERSON)}`],
        ['no date in the header', '<Message><Body></Body></Message>'],
    ])('%s', async (_what, xml) => {
        writeFileSync(out, 'earlier');
        writeFileSync(join(dir, 'broken.xml'), xml);
        const failure = await extractCompanies(dir, out).catch((err: Error) => err);
        expect(failure).toBeInstanceOf(Error);
        // Which file, and nothing that was in it.
        expect((failure as Error).message).toContain('broken.xml');
        expect((failure as Error).message).not.toContain('ИЗМИСЛЕНОВ');
        expect(readFileSync(out, 'utf8')).toBe('earlier');
    });
});

describe('the rule', () => {
    const company = { eik: A, name: 'ПРИМЕР', legalForm: 'EOOD', status: 'N', asOf: '2026-11-17' };

    it('refuses every form named after people, and a personal number in a name', () => {
        expect(mayKeepCompany(company)).toBe(true);
        for (const legalForm of ['ET', 'SD', 'KD', 'KDA', 'KCHT', 'FOUND', 'eood', '']) {
            expect(NAMEABLE_LEGAL_FORMS.has(legalForm)).toBe(false);
            expect(mayKeepCompany({ ...company, legalForm })).toBe(false);
        }
        for (const name of ['', 'ЕТ ПРИМЕР', '„ET-ПРИМЕР“', 'EТ ПРИМЕР', 'Е.Т. ПРИМЕР', 'Е. Т. ПРИМЕР', 'ПРИМЕР ЕТ', 'л.к. №000000000', 'ПРИМЕР, ЕГН', 'ПРИМЕР 0000000000']) {
            expect(mayKeepCompany({ ...company, name })).toBe(false);
        }
        for (const name of ['ЕТАЛОН', 'СОВЕТ', 'НОВЕ ТРАК', 'ПРИМЕР 2005']) {
            expect(mayKeepCompany({ ...company, name })).toBe(true);
        }
    });

    it('writes the name the way people do, once', () => {
        expect(companyDisplayName(company)).toBe('ПРИМЕР ЕООД');
        expect(companyDisplayName({ name: 'ПРИМЕР ЕООД', legalForm: 'EOOD' })).toBe('ПРИМЕР ЕООД');
        expect(companyDisplayName({ name: '„ПРИМЕР-ЕООД’’', legalForm: 'EOOD' })).toBe('„ПРИМЕР-ЕООД’’');
        expect(companyDisplayName({ name: 'ЕООДИЯ', legalForm: 'EOOD' })).toBe('ЕООДИЯ ЕООД');
        expect(companyDisplayName({ name: 'ЗК ПРИМЕР', legalForm: 'K' })).toBe('ЗК ПРИМЕР');
    });
});
