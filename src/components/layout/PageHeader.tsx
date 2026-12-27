"use client";

/**
 * `<PageHeader>` — single canonical page-header primitive (v2-PR-5).
 *
 * Replaces the hand-rolled header blocks across the layout shells:
 * `<EntityListPage header>` and `<EntityDetailLayout>` both consumed
 * to spell out the same flex/wrap/breadcrumbs/title/actions structure
 * with subtly different copy (e.g. `count` vs `description`). One
 * primitive, one composition recipe, one set of test ids.
 *
 * Composition slots (top → bottom inside the title column):
 *
 *   1. breadcrumbs   — Roadmap-2 PR-2 LIFTED these out of the page
 *                       header into the persistent top chrome. The
 *                       prop is still accepted for backward
 *                       compatibility — `useBreadcrumbs` pushes the
 *                       items into the shell-scoped context that
 *                       `<TopChrome>` consumes.
 *   2. back          — `← Label` text link rendered above the
 *                       title. Optional.
 *   3. eyebrow       — small uppercase label above the title (e.g.
 *                       resource name). Optional.
 *   4. title         — `<Heading level={1}>` (required).
 *   5. description   — muted body copy below the title. One sentence,
 *                       ≤ 80 chars. Optional.
 *   6. meta          — horizontal row of badges / chips below the
 *                       description (or title if no description).
 *                       Optional.
 *
 * Right cluster: `actions` — typically a single primary `<Button>`
 * + 1 secondary + 1 overflow menu.
 *
 * Render contract:
 *   - `<header>` element with `flex items-start justify-between
 *     gap-default flex-wrap`.
 *   - Title column (`min-w-0`) carries the breadcrumbs/back/eyebrow/
 *     title/description/meta stack.
 *   - Actions cluster wraps its children in `flex gap-tight flex-wrap`.
 *   - Stable test ids per slot so consumers can target them
 *     consistently in E2E tests.
 *
 * Pairs with:
 *   - `EntityListPage` and `EntityDetailLayout` adopt this primitive
 *     internally (they used to spell the structure inline).
 *   - Application pages that aren't list/detail shells (admin,
 *     dashboards, auth) can — and should — adopt this primitive
 *     directly in subsequent PRs.
 *
 * Why this is one primitive across both shells:
 *   - Identical visual rhythm (typography ratio, spacing, action
 *     cluster placement).
 *   - One place to land "every page header gets a quiet eyebrow"
 *     when v2-PR-12 (List header trio) lands.
 *   - One ratchet target — `<Heading level={1}>` outside the
 *     primitive becomes an architectural smell.
 */

import * as React from "react";
import Link from "next/link";
import { Explained } from "@/components/ui/explained";
import { cn } from "@/lib/cn";
import {
    Breadcrumbs,
    type BreadcrumbItem,
} from "@/components/ui/breadcrumbs";
import { useBreadcrumbs } from "@/components/layout/breadcrumbs-store";
import { PageActions } from "@/components/layout/PageActions";
import { BackAffordance } from "@/components/nav/BackAffordance";
import {
    Caption,
    Eyebrow,
    Heading,
} from "@/components/ui/typography";

/** Static back link — an explicit `← Label` to a fixed href. */
export interface PageHeaderBackLink {
    href: string;
    label: string;
}

/**
 * Smart-back form. Mounts the `<BackAffordance>` primitive, which resolves
 * the destination in two tiers: (1) the in-tab referrer (where the user
 * navigated FROM), (2) the IA-canonical parent (cold load / deep link).
 */
export interface PageHeaderSmartBack {
    smart: true;
}

export type PageHeaderBack = PageHeaderBackLink | PageHeaderSmartBack;

export interface PageHeaderProps {
    /**
     * Breadcrumb trail rendered ABOVE the title. When supplied, prefer
     * this over `back` for deep navigation contexts. Both can co-
     * exist — breadcrumbs convey ancestor depth, back is a one-tap
     * affordance.
     */
    breadcrumbs?: ReadonlyArray<BreadcrumbItem>;
    /**
     * Back-navigation affordance rendered above the title. Two forms:
     *   - `{ href, label }` — a static `← Label` link to a fixed href.
     *   - `{ smart: true }` — the smart back affordance: resolves the
     *     in-tab referrer first, IA-canonical parent second.
     */
    back?: PageHeaderBack;
    /** Small uppercase eyebrow rendered above the title. */
    eyebrow?: React.ReactNode;
    /** Required `<Heading level={1}>` content. */
    title: React.ReactNode;
    /** Optional DOM id placed on the title <Heading> element (E2E anchor). */
    titleId?: string;
    /**
     * Optional descriptive sentence below the title. One sentence,
     * ≤ 80 chars per the v2 polish copy convention.
     */
    description?: React.ReactNode;
    /** An explanation, folded behind «ⓘ» beside the title. */
    explains?: React.ReactNode;
    /**
     * Horizontal row of meta badges / chips below the description
     * (or title if no description).
     */
    meta?: React.ReactNode;
    /** Right-aligned actions (button cluster, overflow menu). */
    actions?: React.ReactNode;
    /** Layout overrides on the outer `<header>` element. */
    className?: string;
    /** Forwarded to the outer `<header>` element. */
    "data-testid"?: string;
}

export function PageHeader({
    breadcrumbs,
    back,
    eyebrow,
    title,
    titleId,
    description,
    explains,
    meta,
    actions,
    className,
    "data-testid": dataTestId,
}: PageHeaderProps) {
    // Roadmap-2 PR-2 — breadcrumbs are ALSO pushed into the
    // shell-scoped context that `<TopChrome>` consumes, so they
    // render in the persistent top chrome on desktop. The local
    // render below is kept for two reasons:
    //   1. Mobile (<md): the top chrome is hidden — the in-page
    //      breadcrumbs are the user's wayfinding cue.
    //   2. Backward compatibility: rendered tests and existing
    //      `data-testid="page-header-breadcrumbs"` E2E selectors
    //      keep working unchanged.
    // On desktop the local breadcrumbs render is hidden via the
    // `md:hidden` class on its wrapper so we don't show two
    // breadcrumb trails at once.
    useBreadcrumbs(breadcrumbs);

    const heading = (
        <Heading level={1} id={titleId} className={cn(back && "mt-1")} data-testid="page-header-title">
            {title}
        </Heading>
    );

    return (
        <header
            className={cn(
                "flex items-start justify-between gap-default flex-wrap",
                className,
            )}
            data-testid={dataTestId}
        >
            <div className="min-w-0">
                {breadcrumbs && breadcrumbs.length > 0 && (
                    <div className="md:hidden">
                        <Breadcrumbs
                            items={breadcrumbs}
                            className="mb-1"
                            data-testid="page-header-breadcrumbs"
                        />
                    </div>
                )}
                {back && 'smart' in back ? (
                    <BackAffordance />
                ) : back ? (
                    <Link
                        href={back.href}
                        className="text-content-muted text-xs hover:text-content-emphasis transition-colors duration-150 ease-out"
                        data-testid="page-header-back"
                    >
                        ← {back.label}
                    </Link>
                ) : null}
                {eyebrow && (
                    <Eyebrow data-testid="page-header-eyebrow">
                        {eyebrow}
                    </Eyebrow>
                )}
                {explains ? (
                    <Explained title={heading} name={typeof title === "string" ? title : undefined}>
                        {explains}
                    </Explained>
                ) : (
                    heading
                )}
                {description !== undefined && description !== null && (
                    <Caption data-testid="page-header-description">
                        {description}
                    </Caption>
                )}
                {meta && (
                    <div
                        className="flex gap-tight mt-1 flex-wrap items-center"
                        data-testid="page-header-meta"
                    >
                        {meta}
                    </div>
                )}
            </div>
            {actions && (
                // Roadmap-3 PR-1 — the page-header action cluster
                // routes through `<PageActions>` so every page
                // header inherits the same right-aligned, gap-tight,
                // wrap-reverse cluster geometry. Pages don't need
                // to wrap their own actions — passing fragment
                // children to the slot is enough.
                <PageActions data-testid="page-header-actions">
                    {actions}
                </PageActions>
            )}
        </header>
    );
}
