import { notFound } from 'next/navigation';
import { getTenantCtx } from '@/app-layer/context';
import { isModuleAvailable } from '@/app-layer/usecases/modules';
import { TABLE_KINDS } from '@/lib/tables/columns';
import { TableImportClient } from './TableImportClient';

export const dynamic = 'force-dynamic';

/** «От таблица»: a farmer's own table into stock, expenses and field details (#3899). */
export default async function TablesPage({ params }: { params: Promise<{ tenantSlug: string }> }) {
    const { tenantSlug } = await params;
    const ctx = await getTenantCtx({ tenantSlug });
    if (!ctx.permissions.canWrite) notFound();
    const [stock, costs] = await Promise.all([isModuleAvailable(ctx, 'INVENTORY'), isModuleAvailable(ctx, 'GRAIN')]);
    const kinds = TABLE_KINDS.filter((kind) => ({ stock, costs, fields: true })[kind]);
    return <TableImportClient tenantSlug={tenantSlug} kinds={kinds} />;
}
