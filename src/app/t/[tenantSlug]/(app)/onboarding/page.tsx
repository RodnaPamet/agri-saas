import { redirect } from 'next/navigation';

/**
 * The old setup page's address, for bookmarks and old emails: it opens the
 * farm's own start page.
 *
 * Not `/start`: everybody who gets this far belongs to the farm, and that
 * wizard would ask them to create a second one.
 */
export default async function OldSetupPage({
    params,
}: {
    params: Promise<{ tenantSlug: string }>;
}) {
    const { tenantSlug } = await params;
    redirect(`/t/${tenantSlug}/dashboard`);
}
