/**
 * A spraying beside the БАБХ register of authorised products (#4037; owner,
 * 2026-12-27: "Warnings only in an elegant way").
 *
 * It never suggests a product or a dose: that was dropped on 2026-10-21 and stays
 * so. It says what does not agree, and only where the register is clear. Prose it
 * cannot read, a dose per tree, a product it cannot find by number: `unclear`,
 * and nothing is said on a form.
 */
import { doseRate, type DoseRate } from './dose-rate';
import { cropsOfUse, registerCrop } from './register-crops';

export interface RegisterUse {
    productName: string;
    pppRegistrationNo: string | null;
    /** The register's own words, crop and pest together. */
    crop: string;
    /** Null when only the words above are known. */
    crops: readonly string[] | null;
    doseMin: number | null;
    doseMax: number | null;
    doseUnit: string | null;
    quarantinePeriodDays: number | null;
    withdrawn: boolean;
}

export interface SprayToCheck {
    productName: string;
    pppRegistrationNo: string | null;
    crop: string | null;
    dose: { value: number; unit: string } | null;
    periodDays: number | null;
}

export type RegisterFinding =
    /** The number typed is on no authorised product. */
    | { code: 'NUMBER_NOT_FOUND'; number: string }
    | { code: 'NOT_ACTIVE' }
    /** Authorised, and for other crops. */
    | { code: 'OTHER_CROPS'; crop: string; crops: readonly string[] }
    /** In the dose's own unit. */
    | { code: 'DOSE_ABOVE' | 'DOSE_BELOW'; limit: number; unit: string }
    /** The period typed is shorter than any the register gives for this crop. */
    | { code: 'PERIOD_SHORTER'; days: number };

export interface RegisterCheck {
    findings: RegisterFinding[];
    /** What could not be compared, for whoever has to say that it was not. */
    unclear: readonly ('PRODUCT' | 'CROP' | 'DOSE' | 'PERIOD')[];
}

/** «01869-ПРЗ-1/19.08.2020», «ПРЗ-1006-3» and «1869» by the number that names the product. */
export function registrationNumber(text: string | null | undefined): string | null {
    const found = /(?:^|[^\d])0*(\d{2,5})(?!\d)/u.exec((text ?? '').replace(/\/.*$/su, ''));
    return found?.[1] ?? null;
}

const LOOKALIKE: Readonly<Record<string, string>> = { A: 'А', B: 'В', C: 'С', E: 'Е', H: 'Н', K: 'К', M: 'М', O: 'О', P: 'Р', T: 'Т', X: 'Х', Y: 'У' };
/** A name without its case, its spaces and the Latin letters typed for Cyrillic ones. */
export function productKey(name: string): string {
    return name.toUpperCase().replace(/[^\p{L}\p{N}]/gu, '').replace(/[ABCEHKMOPTXY]/g, (letter) => LOOKALIKE[letter]!);
}

const PER_AREA = /^(мл|л|кг|гр|г)\.?\s*\/?\s*(?:продукта?|препарата?)?\s*(?:\/|на)\s*(дка|декар|ха)(?![а-я])/iu;
const ANOTHER_DOSE = /\d\s*(?:мл|л|кг|гр|г)\.?\s*\/?\s*(?:продукта?|препарата?)?\s*(?:\/|на)\s*(?:дка|декар|ха)(?![а-я])/iu;

/** A bound of the register as a rate, or null when the cell says more than one simple dose. */
export function registerRate(value: number | null, unit: string | null): DoseRate | null {
    const said = PER_AREA.exec((unit ?? '').trim());
    if (value === null || !said || ANOTHER_DOSE.test((unit ?? '').trim().slice(said[0].length))) return null;
    return doseRate(value, `${said[1]}/${said[2]}`);
}

export function checkAgainstRegister(spray: SprayToCheck, uses: readonly RegisterUse[]): RegisterCheck {
    const number = registrationNumber(spray.pppRegistrationNo);
    const byNumber = number === null ? [] : uses.filter((use) => registrationNumber(use.pppRegistrationNo) === number);
    const key = productKey(spray.productName);
    // «ЛАМША ВГ/АДАЛАМ ВГ»: one authorisation under several names.
    const ofProduct = byNumber.length > 0 ? byNumber
        : uses.filter((use) => [use.productName, ...use.productName.split('/')].some((name) => productKey(name) === key));
    if (ofProduct.length === 0) {
        return number === null ? { findings: [], unclear: ['PRODUCT'] } : { findings: [{ code: 'NUMBER_NOT_FOUND', number }], unclear: [] };
    }
    const active = ofProduct.filter((use) => !use.withdrawn);
    if (active.length === 0) return { findings: [{ code: 'NOT_ACTIVE' }], unclear: [] };

    const crop = registerCrop(spray.crop);
    const read = active.map((use) => ({ use, crops: cropsOfUse(use.crop, use.crops) }));
    const forCrop = crop === null ? [] : read.filter(({ crops }) => crops.named.includes(crop));
    if (crop === null || (forCrop.length === 0 && read.some(({ crops }) => crops.unclear))) return { findings: [], unclear: ['CROP'] };
    if (forCrop.length === 0) {
        return { findings: [{ code: 'OTHER_CROPS', crop, crops: [...new Set(read.flatMap(({ crops }) => crops.named))] }], unclear: [] };
    }

    const findings: RegisterFinding[] = [];
    const unclear: ('DOSE' | 'PERIOD')[] = [];
    const typed = spray.dose && doseRate(spray.dose.value, spray.dose.unit);
    const highest = forCrop.map(({ use }) => registerRate(use.doseMax, use.doseUnit));
    const lowest = forCrop.map(({ use }) => registerRate(use.doseMin, use.doseUnit));
    if (spray.dose && typed && highest.every((rate) => rate?.of === typed.of)) {
        const inTyped = (perDecare: number) => Math.round((spray.dose!.value * perDecare / typed.perDecare) * 1e4) / 1e4;
        const most = Math.max(...highest.map((rate) => rate!.perDecare));
        // «до 200» gives no least dose, so nothing is below it.
        const least = lowest.every((rate) => rate !== null) ? Math.min(...lowest.map((rate) => rate!.perDecare)) : 0;
        if (typed.perDecare > most * 1.001) findings.push({ code: 'DOSE_ABOVE', limit: inTyped(most), unit: spray.dose.unit });
        else if (typed.perDecare < least * 0.999) findings.push({ code: 'DOSE_BELOW', limit: inTyped(least), unit: spray.dose.unit });
    } else if (spray.dose) unclear.push('DOSE');

    const periods = forCrop.map(({ use }) => use.quarantinePeriodDays);
    if (periods.some((days) => days === null)) unclear.push('PERIOD');
    else if (spray.periodDays !== null) {
        const shortest = Math.min(...(periods as number[]));
        if (spray.periodDays < shortest) findings.push({ code: 'PERIOD_SHORTER', days: shortest });
    }
    return { findings, unclear };
}
