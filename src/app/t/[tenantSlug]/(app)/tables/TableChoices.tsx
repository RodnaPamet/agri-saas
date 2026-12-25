'use client';

/** What the table is and which column is which (#3899). Each change reads the file again. */
import { useTranslations } from 'next-intl';
import { Combobox } from '@/components/ui/combobox';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { ToggleGroup } from '@/components/ui/toggle-group';
import type { TableRead } from '@/app-layer/usecases/table-read';
import { COST_CATEGORY_KEYS, PRODUCT_CATEGORIES } from '@/lib/tables/categories';
import { TABLE_FIELDS, type TableKind } from '@/lib/tables/columns';
import type { Choices } from './use-table-import';

const NONE = 'none';

export function TableChoices({
    read,
    kinds,
    category,
    disabled,
    onChange,
}: {
    read: TableRead;
    /** The one the person chose. */
    category: string | undefined;
    kinds: TableKind[];
    disabled: boolean;
    onChange: (choice: Partial<Choices>) => void;
}) {
    const t = useTranslations('tables');
    const headings = read.headings.map((heading, i) => ({ value: String(i), label: heading || t('unnamed', { n: i + 1 }) }));
    const options = [{ value: NONE, label: t('noColumn') }, ...headings];
    const categories = (read.kind === 'costs' ? COST_CATEGORY_KEYS : PRODUCT_CATEGORIES).map((value) => ({
        value,
        label: t(`categories.${value}`),
    }));

    const setColumn = (field: string, chosen: string) => {
        const columns = Object.fromEntries(
            // A column says one thing: taken for this field, it leaves the other.
            Object.entries(read.columns).filter(([other, at]) => other !== field && String(at) !== chosen),
        );
        if (chosen !== NONE) columns[field] = Number(chosen);
        onChange({ columns });
    };

    return (
        <div className="space-y-default">
            <ToggleGroup
                ariaLabel={t('kind')}
                optionClassName="normal-case"
                options={kinds.map((kind) => ({ value: kind, label: t(`kinds.${kind}`), disabled }))}
                selected={read.kind}
                // The columns and the category of one kind mean nothing to another.
                selectAction={(kind) => !disabled && onChange({ kind: kind as TableKind, columns: undefined, category: undefined })}
            />
            {read.missing.length > 0 && (
                <InlineNotice variant="warning">
                    {t('missing', { fields: read.missing.map((field) => t(`fields.${field}`)).join(', ') })}
                </InlineNotice>
            )}
            <div className="grid grid-cols-1 gap-default sm:grid-cols-2 lg:grid-cols-4">
                {Object.keys(TABLE_FIELDS[read.kind]).map((field) => (
                    <FormField key={field} label={t(`fields.${field}`)}>
                        <Combobox
                            options={options}
                            selected={options.find((o) => o.value === String(read.columns[field] ?? NONE)) ?? null}
                            setSelected={(o) => o && setColumn(field, o.value)}
                            matchTriggerWidth
                            buttonProps={{ className: 'w-full', disabled }}
                        />
                    </FormField>
                ))}
            </div>
            {read.asks.includes('DAY_ORDER') && (
                <div className="space-y-tight">
                    <p className="text-sm">{t('askDayOrder')}</p>
                    <ToggleGroup
                        ariaLabel={t('askDayOrder')}
                        optionClassName="normal-case"
                        options={(['DMY', 'MDY'] as const).map((order) => ({ value: order, label: t(`dayOrder.${order}`), disabled }))}
                        selected={read.dayOrder}
                        selectAction={(order) => !disabled && onChange({ dayOrder: order as 'DMY' | 'MDY' })}
                    />
                </div>
            )}
            {read.asks.includes('CATEGORY') && (
                <FormField label={t(read.kind === 'costs' ? 'askCostCategory' : 'askProductCategory')}>
                    <Combobox
                        options={categories}
                        selected={categories.find((o) => o.value === category) ?? null}
                        setSelected={(o) => o && onChange({ category: o.value })}
                        placeholder={t('chooseCategory')}
                        matchTriggerWidth
                        buttonProps={{ className: 'w-full', disabled }}
                    />
                </FormField>
            )}
        </div>
    );
}
