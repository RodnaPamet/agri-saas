import { getTenantCtx } from '@/app-layer/context';
import { RentYearClient } from './RentYearClient';

export const dynamic = 'force-dynamic';

/** «Рента за година» — each owner's rent from the «Аренда» register (#3636). */
export default async function RentYearPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const ctx = await getTenantCtx(await params);
    return <RentYearClient canWrite={ctx.permissions.canWrite} />;
}
