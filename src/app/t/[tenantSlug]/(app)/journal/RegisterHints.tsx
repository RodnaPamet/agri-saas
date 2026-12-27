'use client';

import { useTranslations } from 'next-intl';

import { hintsFor, HINTS_FROM, type RegisterProduct } from '@/lib/agro/register-names';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';

/**
 * One row of the register's products under the search, from the third letter and
 * new with every next one (#4037). It never wraps: more of them scroll sideways.
 */
export function RegisterHints({ typed, onPick }: { typed: string; onPick: (product: RegisterProduct) => void }) {
    const t = useTranslations('journal.register');
    const { data } = useTenantSWR<{ products: RegisterProduct[] }>(typed.trim().length >= HINTS_FROM ? '/journal/register-products' : null);
    const hints = data ? hintsFor(typed, data.products) : [];
    if (hints.length === 0) return null;
    return (
        <div className="flex items-center gap-tight overflow-x-auto whitespace-nowrap border-b border-border-subtle px-3 py-2" role="group" aria-label={t('hints')} data-testid="register-hints">
            {hints.map((product) => (
                <button
                    key={product.name}
                    type="button"
                    className="shrink-0 rounded-md bg-bg-subtle px-2 py-1 text-sm text-content-emphasis hover:bg-bg-muted"
                    title={t('hintNumber', { number: product.number })}
                    onClick={() => onPick(product)}
                >
                    {product.name}
                </button>
            ))}
        </div>
    );
}
