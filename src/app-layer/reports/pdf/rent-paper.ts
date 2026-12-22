/**
 * What «Ведомост» and «Разписка» write the same way: the payer's line, sums,
 * kilograms and dates. Bulgarian by construction: these are signed papers.
 */
import type { RentPayer } from '../../usecases/rent-payouts';

export const INK = '#0f172a';
export const MUTED = '#64748b';
export const RULE = '#cbd5e1';

const moneyFormat = new Intl.NumberFormat('bg-BG', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const kgFormat = new Intl.NumberFormat('bg-BG', { maximumFractionDigits: 1 });
const areaFormat = new Intl.NumberFormat('bg-BG', { minimumFractionDigits: 3, maximumFractionDigits: 3 });

export const eur = (v: number) => `${moneyFormat.format(v)} €`;
export const kilograms = (v: number) => `${kgFormat.format(v)} кг`;
export const decares = (v: number) => areaFormat.format(v);

/** «2026-12-22…» → «22.12.2026 г.» */
export const paperDate = (iso: string) => `${iso.slice(8, 10)}.${iso.slice(5, 7)}.${iso.slice(0, 4)} г.`;

export const payerLine = (payer: RentPayer) => (payer.eik ? `${payer.name}, ЕИК ${payer.eik}` : payer.name);
