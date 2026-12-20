'use client';

import Link from 'next/link';
import { useTranslations } from 'next-intl';

import { HUBS, navReaches, type HubId } from '@/lib/nav/hub-trial';
import { usePermissions, useTenantHref } from '@/lib/tenant-context-provider';
import { useNavSections } from '@/components/layout/SidebarNav';
import { Msgs } from '@/components/ui/icons/nucleo/msgs';
import { CircleUser } from '@/components/ui/icons/nucleo/circle-user';
import { ShieldCheck } from '@/components/ui/icons/nucleo/shield-check';
import { Gear } from '@/components/ui/icons/nucleo/gear';
import { EmptyState } from '@/components/ui/empty-state';

type NavItem = ReturnType<typeof useNavSections>[number]['items'][number];

interface LauncherLink {
    href: string;
    label: string;
    icon: NavItem['icon'] | typeof Msgs;
    badge?: NavItem['badge'];
}

/**
 * The links a hub offers, resolved against the LIVE gated nav — the same
 * source the sidebar and the bar render from — so a hub can never offer a
 * screen the caller cannot reach. A preference, never a grant.
 */
export function HubLauncher({ hub }: { hub: HubId }) {
    const t = useTranslations('hubNav');
    const tenantHref = useTenantHref();
    const perms = usePermissions();
    const items = useNavSections().flatMap((s) => s.items);

    const links: LauncherLink[] = [];
    for (const suffix of HUBS[hub].holds) {
        if (!navReaches(suffix, items)) continue;
        if (suffix === '/exchange/threads') {
            // The message inbox (P8.4) has no nav item of its own.
            links.push({ href: tenantHref('/exchange/threads'), label: t('messages'), icon: Msgs });
            continue;
        }
        const item = items.find((it) => it.href.endsWith(suffix));
        if (item) links.push(item);
    }
    if (hub === 'profile') {
        links.push({ href: '/account/profile', label: t('yourProfile'), icon: CircleUser });
        links.push({ href: '/account/security', label: t('security'), icon: ShieldCheck });
        if (perms.admin.view) {
            links.push({ href: tenantHref('/admin'), label: t('farmSettings'), icon: Gear });
        }
    }

    if (links.length === 0) {
        return <EmptyState title={t('empty')} />;
    }

    return (
        <ul className="grid grid-cols-1 gap-default sm:grid-cols-2" data-testid={`hub-launcher-${hub}`}>
            {links.map((link) => {
                const Icon = link.icon;
                return (
                    <li key={link.href}>
                        <Link
                            href={link.href}
                            className="flex min-h-[56px] items-center gap-default rounded-lg border border-border-default bg-bg-default p-default text-content-emphasis transition-colors hover:bg-bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)]"
                        >
                            <Icon className="h-5 w-5 shrink-0 text-content-muted" aria-hidden="true" />
                            <span className="flex-1 text-sm font-medium">{link.label}</span>
                            {link.badge != null && (
                                <span className="text-xs text-content-muted">{link.badge}</span>
                            )}
                        </Link>
                    </li>
                );
            })}
        </ul>
    );
}
