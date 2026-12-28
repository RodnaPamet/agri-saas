import { isValidEik } from '@/lib/bg-identifiers';

/**
 * Made-up ЕИК that pass the checksum, in order. They start at 999 000 000, which
 * the register is nowhere near handing out.
 */
export function madeUpEiks(count: number, from = 999_000_000): string[] {
    const out: string[] = [];
    for (let n = from; out.length < count; n += 1) if (isValidEik(String(n))) out.push(String(n));
    return out;
}
