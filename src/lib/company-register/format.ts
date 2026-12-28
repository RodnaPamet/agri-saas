/**
 * The file that carries the Търговски регистър's company names to the server,
 * and the one rule for which companies may be in it (OD21, #3862).
 *
 * It is made on a person's computer (`scripts/company-register-extract.ts`) and
 * read by `dist/company-register.mjs import`. The register's own files, which
 * list people, never reach the server.
 *
 * Gzipped lines of JSON: a header, one array per company, and a last line with
 * the count, so that a file cut short is noticed.
 */
import { isValidEik } from '@/lib/bg-identifiers';

export const COMPANY_FILE_FORMAT = 'agrent-company-register/1';

/**
 * The legal forms whose name is the company's and not a person's, by the
 * register's own code. A list of what MAY enter: a form that is missing, new or
 * misspelt is left out.
 *
 * Left out on purpose: ET (a sole trader's firm is their own name, OD2), SD, KD
 * and KDA (named after the partners), KCHT and BFLE (a branch, which may be a
 * foreign person's), FOUND (often named after a person, and never a farm).
 */
export const NAMEABLE_LEGAL_FORMS: ReadonlySet<string> = new Set([
    'OOD', 'EOOD', 'AD', 'EAD', 'IAD', 'IEAD', 'DPK', 'EDPK', // companies
    'K', 'ED', 'EKD', 'LEKD', // cooperatives, European companies
    'TPP', 'TPPD', 'TPPO', // public enterprises
    'ASSOC', 'CC', // associations, читалища
]);

export interface CompanyRecord {
    eik: string;
    name: string;
    legalForm: string;
    status: string | null;
    /** YYYY-MM-DD. */
    asOf: string;
}

/**
 * A sole trader filed under another form («ЕТ», in either alphabet, with dots or
 * without, anywhere in the name), or a personal number inside the name.
 */
const NAMES_A_PERSON = /(?<!\p{L})[ЕE][.\s]*[ТT](?!\p{L})|\d{9}|ЕГН|ЛНЧ/iu;

const DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * May this company's name be kept? The branch code (13 digits) is refused: a
 * branch is not a farm's own number, and its owner's form is not in the record.
 */
export function mayKeepCompany(c: CompanyRecord): boolean {
    return /^\d{9}$/.test(c.eik) && isValidEik(c.eik)
        && NAMEABLE_LEGAL_FORMS.has(c.legalForm)
        && c.name.length > 0 && c.name.length <= 500 && !NAMES_A_PERSON.test(c.name)
        && (c.status === null || /^[A-Z]{1,4}$/.test(c.status))
        && DAY.test(c.asOf) && !Number.isNaN(Date.parse(c.asOf));
}

/** The register's file for the company is closed. */
export const isClosedStatus = (status: string | null): boolean => status === 'C' || status === 'L';

const SHOWN_FORM: Readonly<Record<string, string>> = { OOD: 'ООД', EOOD: 'ЕООД', AD: 'АД', EAD: 'ЕАД' };

/** The name as people write it: «ПРИМЕР ЕООД». Other forms are part of the name. */
export function companyDisplayName({ name, legalForm }: Pick<CompanyRecord, 'name' | 'legalForm'>): string {
    const form = SHOWN_FORM[legalForm];
    return !form || name.toUpperCase().split(/[^\p{L}\p{N}]+/u).includes(form) ? name : `${name} ${form}`;
}

export const headerLine = (h: { through: string; files: number }): string =>
    JSON.stringify({ format: COMPANY_FILE_FORMAT, ...h });
export const companyLine = (c: CompanyRecord): string =>
    JSON.stringify([c.eik, c.name, c.legalForm, c.status, c.asOf]);
export const lastLine = (companies: number): string => JSON.stringify({ end: true, companies });

/**
 * What is wrong with a file. The message names a line, never what is on it.
 */
export class CompanyFileError extends Error {
    constructor(readonly code: string, detail: string) {
        super(detail);
        this.name = 'CompanyFileError';
    }
}

function json(line: string, at: number): unknown {
    try {
        return JSON.parse(line);
    } catch {
        throw new CompanyFileError('NOT_READABLE', `line ${at} is not JSON`);
    }
}

export function readHeader(line: string | undefined): { through: string } {
    const h = (line === undefined ? null : json(line, 1)) as { format?: unknown; through?: unknown } | null;
    if (h?.format !== COMPANY_FILE_FORMAT || typeof h.through !== 'string' || !DAY.test(h.through)) {
        throw new CompanyFileError('NOT_A_COMPANY_FILE', `the first line is not a ${COMPANY_FILE_FORMAT} header`);
    }
    return { through: h.through };
}

/** A company, or the count on the last line. */
export function readLine(line: string, at: number): CompanyRecord | { companies: number } {
    const v = json(line, at);
    if (Array.isArray(v)) {
        const [eik, name, legalForm, status, asOf] = v as unknown[];
        if (
            v.length === 5 && typeof eik === 'string' && typeof name === 'string' && typeof legalForm === 'string'
            && (status === null || typeof status === 'string') && typeof asOf === 'string'
        ) {
            const company = { eik, name, legalForm, status, asOf };
            if (mayKeepCompany(company)) return company;
            throw new CompanyFileError('COMPANY_NOT_ALLOWED', `line ${at} is a company that may not be stored`);
        }
    } else {
        const end = v as { end?: unknown; companies?: unknown } | null;
        if (end?.end === true && typeof end.companies === 'number') return { companies: end.companies };
    }
    throw new CompanyFileError('NOT_READABLE', `line ${at} is not a company`);
}
