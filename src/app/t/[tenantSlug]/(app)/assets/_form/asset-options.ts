import type { ComboboxOption } from '@/components/ui/combobox';
import { buildAssetCriticalityLabels, buildAssetStatusLabels } from '../filter-defs';

/**
 * Shared dropdown option sets for the asset create + edit forms
 * (agricultural assets — machines, buildings, equipment).
 *
 * Built from the same translated vocabulary as the list page's filters, so a
 * farmer picks the words they will later filter by. `t` is
 * `useTranslations('assets')`.
 */
type T = (key: string) => string;

const toOptions = (labels: Record<string, string>): ComboboxOption[] =>
    Object.entries(labels).map(([value, label]) => ({ value, label }));

export const buildAssetCriticalityOptions = (t: T): ComboboxOption[] =>
    toOptions(buildAssetCriticalityLabels(t));

export const buildAssetStatusOptions = (t: T): ComboboxOption[] =>
    toOptions(buildAssetStatusLabels(t));
