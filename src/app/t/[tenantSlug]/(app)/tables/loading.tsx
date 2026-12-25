import { SkeletonDataTable, SkeletonPageHeader } from '@/components/ui/skeleton';
import { getTranslations } from 'next-intl/server';

export default async function TablesLoading() {
    const t = await getTranslations('tables');
    return (
        <div className="space-y-section animate-fadeIn" aria-busy="true" aria-label={t('reading')}>
            <SkeletonPageHeader />
            <SkeletonDataTable rows={6} cols={5} />
        </div>
    );
}
