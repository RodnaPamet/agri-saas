'use client';
/* TODO(swr-migration): this file has fetch-on-mount + setState
 * patterns flagged by react-hooks/set-state-in-effect. Each call site
 * carries an inline disable directive; collectively they should
 * migrate to useTenantSWR (Epic 69 shape) so the rule can lift. */

/**
 * Members & Roles admin — Epic 48 DataTable migration.
 *
 * Two stacked DataTables (members + pending invites) replacing
 * the previous hand-rolled `<table className="data-table">`
 * markup. Same data, same handlers, same stable IDs — the only
 * thing that changes is the rendering layer.
 *
 * The page stays in the ListPageShell-coverage exemption list
 * for the same reason `admin/api-keys/page.tsx` is exempt:
 * multi-table layout (members + invites stacked) doesn't fit
 * the viewport-clamp pattern that ListPageShell exists for.
 */

import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useTranslations } from 'next-intl';
import { Card, cardVariants } from '@/components/ui/card';
import { useMemo, useState, useEffect, useCallback, useRef } from 'react';
import { useTenantApiUrl, useTenantHref } from '@/lib/tenant-context-provider';
import {
    Users, UserPlus, ChevronDown, Shield, XCircle,
    MoreVertical, UserMinus, Mail, Monitor, Award,
    Trash2, RotateCcw,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { StatusBadge, statusBadgeVariants } from '@/components/ui/status-badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Skeleton, SkeletonButton } from '@/components/ui/skeleton';
import { Modal } from '@/components/ui/modal';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { FormField } from '@/components/ui/form-field';
import { DatePicker, parseYMD, toYMD, type DateValue } from '@/components/ui/date-picker';
import { Input } from '@/components/ui/input';
import { Combobox, ComboboxOption } from '@/components/ui/combobox';
import { Tooltip } from '@/components/ui/tooltip';
import { DataTable, createColumns, useBulkDelete } from '@/components/ui/table';
import { Popover } from '@/components/ui/popover';
import { InitialsAvatar } from '@/components/ui/initials-avatar';
import { InlineNotice } from '@/components/ui/inline-notice';
import { cn } from '@/lib/cn';
import { Heading } from '@/components/ui/typography';
import { PageBreadcrumbs } from '@/components/layout/PageBreadcrumbs';
import { useToast, useToastWithUndo } from '@/components/ui/hooks';
import { FilledByAssistant } from '@/components/ai/filled-by-assistant';
import { startRecordId, startText } from '@/lib/assistant/form-start';
import { useFillOnce, useFormStart } from '@/lib/hooks/use-form-start';

// ─── Types ───

interface CustomRoleOption {
    id: string;
    name: string;
    baseRole: string;
}

interface Member {
    id: string;
    userId: string;
    role: string;
    customRoleId: string | null;
    customRole: { id: string; name: string } | null;
    status: string;
    invitedAt: string | null;
    deactivatedAt: string | null;
    createdAt: string;
    user: {
        id: string;
        name: string | null;
        email: string;
        image: string | null;
        createdAt: string;
    };
    invitedBy: { id: string; name: string | null } | null;
    /** Epic C.3 — count of live (non-revoked, non-expired) sessions. */
    activeSessionCount?: number;
    /** БАБХ farm-record — plant-protection certificates. */
    applicatorCertNo?: string | null;
    applicatorCertUntil?: string | null;
    agronomistCertNo?: string | null;
    agronomistName?: string | null;
}

interface MemberSession {
    sessionId: string;
    userId: string;
    tenantId: string | null;
    ipAddress: string | null;
    userAgent: string | null;
    createdAt: string;
    expiresAt: string;
    lastActiveAt: string;
}


import { inviteStatusBadge, type Invite } from './invite-status';

const ROLES = ['ADMIN', 'EDITOR', 'AUDITOR', 'READER', 'MECHANISATOR'] as const;
const ROLE_VARIANT: Record<string, 'error' | 'info' | 'warning' | 'neutral'> = {
    ADMIN: 'error',
    EDITOR: 'info',
    AUDITOR: 'warning',
    READER: 'neutral',
};
const STATUS_VARIANT: Record<string, 'success' | 'warning' | 'error' | 'neutral'> = {
    ACTIVE: 'success',
    INVITED: 'warning',
    DEACTIVATED: 'error',
    REMOVED: 'neutral',
};

// ─── Row-action menu (canonical Popover — bottom sheet on mobile,
//     portalled on desktop so it escapes the DataTable overflow clip +
//     the z-30 BottomTabBar). Each row owns its own open state. ───
interface MemberRowActionsProps {
    member: Member;
    onChangeRole: (m: Member) => void;
    onViewSessions: (m: Member) => void;
    onCertificates: (m: Member) => void;
    onDeactivate: (m: Member) => void;
    onReactivate: (m: Member) => void;
    onRemove: (m: Member) => void;
}

function MemberRowActions({
    member,
    onChangeRole,
    onViewSessions,
    onCertificates,
    onDeactivate,
    onReactivate,
    onRemove,
}: MemberRowActionsProps) {
    const t = useTranslations('admin.members');
    const [open, setOpen] = useState(false);
    const isActive = member.status === 'ACTIVE';
    const run = (fn: (m: Member) => void) => {
        setOpen(false);
        fn(member);
    };
    return (
        <div className="inline-block text-right" onClick={(e) => e.stopPropagation()}>
            <Popover
                openPopover={open}
                setOpenPopover={setOpen}
                align="end"
                content={
                    <Popover.Menu>
                        {isActive && (
                            <>
                                <Popover.Item
                                    icon={<Shield className="w-3.5 h-3.5" />}
                                    id={`action-change-role-${member.id}`}
                                    onClick={() => run(onChangeRole)}
                                >
                                    {t('changeRole')}
                                </Popover.Item>
                                <Popover.Item
                                    icon={<Monitor className="w-3.5 h-3.5" />}
                                    id={`action-view-sessions-${member.id}`}
                                    onClick={() => run(onViewSessions)}
                                >
                                    {t('viewSessions')}
                                </Popover.Item>
                                <Popover.Item
                                    icon={<Award className="w-3.5 h-3.5" />}
                                    id={`action-certificates-${member.id}`}
                                    onClick={() => run(onCertificates)}
                                >
                                    {t('certificates')}
                                </Popover.Item>
                                <Popover.Item
                                    icon={<UserMinus className="w-3.5 h-3.5" />}
                                    destructive
                                    id={`action-deactivate-${member.id}`}
                                    onClick={() => run(onDeactivate)}
                                >
                                    {t('deactivate')}
                                </Popover.Item>
                            </>
                        )}
                        {member.status === 'DEACTIVATED' && (
                            <Popover.Item
                                icon={<RotateCcw className="w-3.5 h-3.5" />}
                                id={`action-reactivate-${member.id}`}
                                onClick={() => run(onReactivate)}
                            >
                                {t('reactivate')}
                            </Popover.Item>
                        )}
                        {/* Remove (→ REMOVED) — available for every member row. */}
                        <Popover.Item
                            icon={<Trash2 className="w-3.5 h-3.5" />}
                            destructive
                            id={`action-remove-${member.id}`}
                            onClick={() => run(onRemove)}
                        >
                            {t('removeVerb')}
                        </Popover.Item>
                    </Popover.Menu>
                }
            >
                <Button
                    variant="secondary"
                    size="xs"
                    icon={<MoreVertical className="w-3.5 h-3.5" />}
                    id={`member-menu-${member.id}`}
                    aria-label={t('memberActions')}
                    className="min-h-[44px] min-w-[44px] sm:min-h-0 sm:min-w-0"
                />
            </Popover>
        </div>
    );
}

export default function MembersAdminPage() {
    const { formatDate } = useDateFormat();
    const t = useTranslations('admin.members');
    // Tenant roles and membership statuses were rendered as the RAW ENUM —
    // a Bulgarian admin read "OWNER" and "ACTIVE". `authEnums` is the shared
    // vocabulary for both, so the phone and the web cannot drift into two
    // wordings the way crop names did.
    const tEnum = useTranslations('authEnums');
    const tCommon = useTranslations('common');
    /** Enum → label, degrading to the raw value rather than a key path. */
    const roleLabel = (r: string) => (tEnum.has(`role.${r}`) ? tEnum(`role.${r}`) : r);
    const statusLabel = (v: string) =>
        tEnum.has(`membershipStatus.${v}`) ? tEnum(`membershipStatus.${v}`) : v;
    // Built here rather than at module scope: the labels need a translator and
    // a hook cannot run at module scope. Memoized on `tEnum` rather than on
    // `roleLabel` — the latter is a fresh closure every render, and an
    // unmemoized value in this scope makes the React Compiler bail out of
    // preserving the memoization on the callbacks below ("Compilation
    // Skipped: Existing memoization could not be preserved"), which is an
    // ESLint ERROR here, not a warning.
    const roleOptions = useMemo<ComboboxOption[]>(
        () => ROLES.map((r) => ({
            value: r,
            label: tEnum.has(`role.${r}`) ? tEnum(`role.${r}`) : r,
        })),
        [tEnum],
    );
    const apiUrl = useTenantApiUrl();
    const tenantHref = useTenantHref();
    const triggerUndoToast = useToastWithUndo();

    // ─── State ───
    const [members, setMembers] = useState<Member[]>([]);
    // Latest-members mirror so row handlers (e.g. the optimistic remove
    // snapshot) always read the current list without forcing the memoized
    // columns to re-derive on every list change. Updated in an effect (not
    // during render) so the component stays React-Compiler-optimizable.
    const membersRef = useRef<Member[]>([]);
    useEffect(() => {
        membersRef.current = members;
    }, [members]);
    const [invites, setInvites] = useState<Invite[]>([]);
    const [loading, setLoading] = useState(true);
    // R14-PR7 — standalone search input retired. Member lists are
    // typically <50; users can scroll or navigate to a specific
    // member via the global command palette (⌘K).
    const [error, setError] = useState<string | null>(null);
    const [success, setSuccess] = useState<string | null>(null);

    // Invite form
    const [showInvite, setShowInvite] = useState(false);
    const [inviteEmail, setInviteEmail] = useState('');
    const [inviteRole, setInviteRole] = useState<string>('READER');
    const [inviting, setInviting] = useState(false);

    // An invitation the assistant prepared (#3891). The page itself is the
    // administrator's, so whoever is here may send it.
    const [inviteFilled, setInviteFilled] = useState(false);
    const { start: inviteStart, done: forgetInviteStart } = useFormStart('member_invite', true);
    useFillOnce(
        inviteStart,
        true,
        (inviteStart) => {
            setInviteEmail(startText(inviteStart.values, 'email') ?? '');
            setInviteRole(startText(inviteStart.values, 'role') ?? 'READER');
            setInviteFilled(true);
            setShowInvite(true);
        },
        forgetInviteStart,
    );

    // Role change
    const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
    const [pendingRole, setPendingRole] = useState<string>('');
    const [pendingCustomRoleId, setPendingCustomRoleId] = useState<string | null>(null);
    const [changingRole, setChangingRole] = useState(false);

    // Custom roles
    const [customRoles, setCustomRoles] = useState<CustomRoleOption[]>([]);

    // Row-action menus are now canonical <Popover>s that own their own
    // open state per row (see <MemberRowActions>) — no page-level
    // openMenuId + click-away div.

    // Epic C.3 — sessions modal
    const [sessionsModalUser, setSessionsModalUser] = useState<Member | null>(null);
    const [memberSessions, setMemberSessions] = useState<MemberSession[]>([]);
    const [sessionsLoading, setSessionsLoading] = useState(false);
    const [revokingSessionId, setRevokingSessionId] = useState<string | null>(null);

    // БАБХ farm-record — plant-protection certificates modal
    const [certsModalMember, setCertsModalMember] = useState<Member | null>(null);
    const [certApplicator, setCertApplicator] = useState('');
    const [certUntil, setCertUntil] = useState<DateValue>(null);
    const [certAgronomistName, setCertAgronomistName] = useState('');
    const [certAgronomistNo, setCertAgronomistNo] = useState('');
    const [savingCerts, setSavingCerts] = useState(false);
    const [certsFilled, setCertsFilled] = useState(false);

    // ─── Data fetching ───
    const fetchMembers = useCallback(async () => {
        try {
            const [membersRes, invitesRes, rolesRes] = await Promise.all([
                fetch(apiUrl('/admin/members')),
                fetch(apiUrl('/admin/members?view=invites')),
                fetch(apiUrl('/admin/roles')),
            ]);
            if (membersRes.ok) setMembers(await membersRes.json());
            if (invitesRes.ok) setInvites(await invitesRes.json());
            if (rolesRes.ok) {
                const allRoles = await rolesRes.json();
                setCustomRoles(allRoles.filter((r: CustomRoleOption & { isActive: boolean }) => r.isActive));
            }
        } catch {
            setError(t('loadFailed'));
        } finally {
            setLoading(false);
        }
    }, [apiUrl, t]);

    // eslint-disable-next-line react-hooks/set-state-in-effect -- the setState lands after an await, in a later task, so this is not the synchronous render cascade the rule is about; the loader is an async useCallback whose deps cannot change while mounted, so it runs once
    useEffect(() => { fetchMembers(); }, [fetchMembers]);

    // Bulk-revoke for the pending-invitations table — selection action-row.
    const { batchAction: inviteBulkAction, dialog: inviteRevokeDialog } =
        useBulkDelete<Invite>({
            entitySingular: t('invitationSingular'),
            entityPlural: t('invitationPlural'),
            verb: 'Revoke',
            onDelete: async (inviteIds) => {
                const res = await fetch(apiUrl('/admin/invites/bulk/delete'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ inviteIds }),
                });
                if (!res.ok) throw new Error(t('revokeInvitesFailed'));
                await fetchMembers();
            },
        });

    // Bulk "Remove" (→ REMOVED) — selection action-row. Hard removal; the
    // usecase skips your own membership and protects the last active
    // OWNER/ADMIN. Deactivate is the sibling batch action (defined inline on
    // the DataTable below) so the action-row offers BOTH choices.
    const { batchAction: removeBulkAction, dialog: removeBulkDialog } =
        useBulkDelete<Member>({
            entitySingular: t('memberSingular'),
            entityPlural: t('memberPlural'),
            verb: 'Remove',
            onDelete: async (membershipIds) => {
                const res = await fetch(apiUrl('/admin/members/bulk/remove'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ membershipIds }),
                });
                if (!res.ok) throw new Error(t('removeMembersFailed'));
                setSuccess(t('membersRemoved', { count: membershipIds.length }));
                await fetchMembers();
            },
        });

    // ─── Handlers (unchanged from pre-migration) ───
    async function handleInvite() {
        if (!inviteEmail.trim()) return;
        setError(null);
        setSuccess(null);
        setInviting(true);

        try {
            const res = await fetch(apiUrl('/admin/members'), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email: inviteEmail.trim().toLowerCase(), role: inviteRole }),
            });

            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: t('inviteFailed') }));
                setError(err.error || err.message || t('inviteFailed'));
                return;
            }

            const data = await res.json();
            // The route always creates an invite and reports whether the email
            // actually went out (emailSent). When it didn't — e.g. SMTP isn't
            // configured — be honest and surface the acceptance link so the
            // admin can share it manually instead of a false "emailed" toast.
            setSuccess(
                data.emailSent
                    ? t('inviteEmailed', { email: inviteEmail })
                    : t('inviteCreatedNoEmail', { email: inviteEmail, link: `${window.location.origin}${data.url ?? ''}` }),
            );
            setInviteEmail('');
            setInviteRole('READER');
            setInviteFilled(false);
            setShowInvite(false);
            await fetchMembers();
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setInviting(false);
        }
    }

    async function handleRoleChange(membershipId: string) {
        setError(null);
        setSuccess(null);
        setChangingRole(true);

        try {
            const member = membersRef.current.find(m => m.id === membershipId);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const payload: Record<string, any> = {};
            if (pendingRole && pendingRole !== member?.role) {
                payload.role = pendingRole;
            }
            if (pendingCustomRoleId !== (member?.customRoleId ?? null)) {
                payload.customRoleId = pendingCustomRoleId;
            }

            if (Object.keys(payload).length === 0) {
                setEditingRoleId(null);
                return;
            }

            const res = await fetch(apiUrl(`/admin/members/${membershipId}`), {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            });

            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: t('roleChangeFailed') }));
                setError(err.error || err.message || t('roleChangeFailed'));
                return;
            }

            setSuccess(t('roleUpdated'));
            setEditingRoleId(null);
            await fetchMembers();
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setChangingRole(false);
        }
    }

    async function handleDeactivate(membershipId: string, email: string) {
        setError(null);
        setSuccess(null);

        try {
            const res = await fetch(apiUrl(`/admin/members/${membershipId}/deactivate`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
            });

            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: t('deactivationFailed') }));
                setError(err.error || err.message || t('deactivationFailed'));
                return;
            }

            setSuccess(t('memberDeactivated', { email }));
            await fetchMembers();
        } catch (err) {
            setError((err as Error).message);
        }
    }

    // Bulk "Deactivate" — the reversible sibling of bulk Remove. A plain
    // BatchAction (not useBulkDelete, whose canonical danger verbs exclude
    // "Deactivate"); a lightweight confirm matches the per-row deactivate.
    function handleBulkDeactivate(membershipIds: string[]) {
        if (membershipIds.length === 0) return;
        setError(null);
        setSuccess(null);
        // Epic 67 — undo-toast instead of a blocking confirm(). The
        // deactivation is deferred: it commits after the 5s window unless
        // the operator hits Undo. Not optimistic (deactivated members stay
        // in the list with a Reactivate action) — refresh once it commits.
        triggerUndoToast({
            message: t('membersDeactivated', { count: membershipIds.length }),
            undoMessage: t('undo'),
            action: async () => {
                const res = await fetch(apiUrl('/admin/members/bulk/delete'), {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ membershipIds }),
                });
                if (!res.ok) {
                    const err = await res.json().catch(() => ({ error: t('deactivationFailed') }));
                    throw new Error(err.error || err.message || t('deactivationFailed'));
                }
                await fetchMembers();
            },
            onError: (err) => setError((err as Error).message),
        });
    }

    // Reactivate a deactivated member (constructive — no confirm needed).
    async function handleReactivate(membershipId: string, email: string) {
        setError(null);
        setSuccess(null);
        try {
            const res = await fetch(apiUrl(`/admin/members/${membershipId}/reactivate`), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({ error: t('reactivateFailed') }));
                setError(err.error || err.message || t('reactivateFailed'));
                return;
            }
            setSuccess(t('memberReactivated', { email }));
            await fetchMembers();
        } catch (err) {
            setError((err as Error).message);
        }
    }

    // Fully remove a member (→ REMOVED) — leaves the members list.
    function handleRemove(membershipId: string, email: string) {
        setError(null);
        setSuccess(null);
        // Epic 67 — optimistic remove + undo-toast (no blocking confirm()).
        // The row leaves the list immediately; the DELETE commits after the
        // 5s window unless the operator hits Undo, which restores the row.
        const snapshot = membersRef.current;
        setMembers((prev) => prev.filter((m) => m.id !== membershipId));
        triggerUndoToast({
            message: t('memberRemoved', { email }),
            undoMessage: t('undo'),
            action: async () => {
                const res = await fetch(apiUrl(`/admin/members/${membershipId}`), {
                    method: 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                });
                if (!res.ok) {
                    const err = await res.json().catch(() => ({ error: t('removeFailed') }));
                    throw new Error(err.error || err.message || t('removeFailed'));
                }
            },
            undoAction: () => setMembers(snapshot),
            onError: (err) => {
                setMembers(snapshot);
                setError((err as Error).message);
            },
        });
    }

    const openSessionsModal = useCallback(async (member: Member) => {
        setSessionsModalUser(member);
        setSessionsLoading(true);
        setMemberSessions([]);
        try {
            const res = await fetch(
                apiUrl(`/admin/sessions?userId=${encodeURIComponent(member.userId)}`),
            );
            if (res.ok) {
                const data = await res.json() as { sessions: MemberSession[] };
                setMemberSessions(data.sessions);
            } else {
                setError(t('loadSessionsFailed'));
            }
        } catch {
            setError('Failed to load sessions');
        } finally {
            setSessionsLoading(false);
        }
    }, [apiUrl, t]);

    const closeSessionsModal = useCallback(() => {
        setSessionsModalUser(null);
        setMemberSessions([]);
    }, []);

    // ── БАБХ farm-record — certificates modal ──
    const openCertsModal = useCallback((member: Member) => {
        setCertsModalMember(member);
        setCertApplicator(member.applicatorCertNo ?? '');
        setCertUntil(parseYMD(member.applicatorCertUntil?.slice(0, 10)));
        setCertAgronomistName(member.agronomistName ?? '');
        setCertAgronomistNo(member.agronomistCertNo ?? '');
        setCertsFilled(false);
    }, []);

    // Certificates the assistant prepared (#3891): they wait for the list, so
    // what was not said stays as it is saved.
    const { start: certsStart, done: forgetCertsStart } = useFormStart('member_certificates', true);
    const { error: sayError } = useToast();
    useFillOnce(
        certsStart,
        !loading,
        (certsStart) => {
            const said = certsStart.values;
            const userId = startRecordId(said, 'chosenMember');
            const member = members.find((m) => m.userId === userId && m.status === 'ACTIVE');
            if (member === undefined) {
                sayError(tCommon('startRecordMissing'));
            } else {
                openCertsModal(member);
                setCertApplicator((saved) => startText(said, 'applicatorCertNo') ?? saved);
                setCertAgronomistName((saved) => startText(said, 'agronomistName') ?? saved);
                setCertAgronomistNo((saved) => startText(said, 'agronomistCertNo') ?? saved);
                setCertsFilled(true);
            }
        },
        forgetCertsStart,
    );

    const closeCertsModal = useCallback(() => {
        setCertsModalMember(null);
    }, []);

    const handleSaveCerts = useCallback(async () => {
        if (!certsModalMember) return;
        setSavingCerts(true);
        setError(null);
        setSuccess(null);
        try {
            const res = await fetch(
                apiUrl(`/admin/members/${certsModalMember.id}/certificates`),
                {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        applicatorCertNo: certApplicator.trim() || null,
                        applicatorCertUntil: toYMD(certUntil),
                        agronomistName: certAgronomistName.trim() || null,
                        agronomistCertNo: certAgronomistNo.trim() || null,
                    }),
                },
            );
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                setError(err?.error?.message || err?.error || t('saveCertsFailed'));
                return;
            }
            setSuccess(t('certsUpdated'));
            setCertsModalMember(null);
            await fetchMembers();
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setSavingCerts(false);
        }
    }, [certsModalMember, apiUrl, certApplicator, certUntil, certAgronomistName, certAgronomistNo, t, fetchMembers]);

    /**
     * What is awaiting confirmation (#2209). Two unrelated destructive actions
     * on one page, so a discriminated union rather than two booleans.
     *
     * Each variant carries everything its dialog needs to NAME the target and
     * everything the action needs to perform it. `email` is captured, not
     * looked up at confirm time: the member list refetches while the dialog is
     * open, and resolving the row later could deactivate a different person
     * than the one the dialog named.
     */
    type PendingConfirm =
        | { kind: 'deactivate'; membershipId: string; email: string }
        | { kind: 'revokeSession'; sessionId: string };
    const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(null);

    const handleRevokeSession = useCallback(async (sessionId: string) => {
        if (!sessionsModalUser) return;
        setRevokingSessionId(sessionId);
        try {
            const res = await fetch(apiUrl('/admin/sessions'), {
                method: 'DELETE',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ sessionId, reason: `Revoked from members admin UI` }),
            });
            if (!res.ok) {
                const err = await res.json().catch(() => ({}));
                setError(err?.error?.message || t('revocationFailed'));
                return;
            }
            setMemberSessions((sessions) => sessions.filter((s) => s.sessionId !== sessionId));
            setSuccess(t('sessionRevoked'));
            void fetchMembers();
        } catch (err) {
            setError((err as Error).message);
        } finally {
            setRevokingSessionId(null);
        }
    }, [apiUrl, fetchMembers, sessionsModalUser, t]);

    // ─── Filter (R14-PR7 — search retired; full list shown) ───
    const filteredMembers = members;

    // ─── Members DataTable columns ───
    const memberColumns = useMemo(
        () => createColumns<Member>([
            {
                id: 'member',
                header: t('colMember'),
                accessorFn: (m) => m.user.name ?? m.user.email,
                cell: ({ row }) => {
                    const m = row.original;
                    return (
                        <div className="flex items-center gap-tight">
                            <InitialsAvatar
                                value={m.user.name || m.user.email}
                                size="md"
                                imageUrl={m.user.image}
                            />
                            <span className="text-sm font-medium text-content-emphasis">{m.user.name || '—'}</span>
                        </div>
                    );
                },
                meta: { mobileCard: { slot: 'title' } },
            },
            {
                id: 'email',
                header: t('colEmail'),
                accessorFn: (m) => m.user.email,
                cell: ({ row }) => (
                    <span className="text-content-muted">{row.original.user.email}</span>
                ),
                meta: { mobileCard: { slot: 'subtitle' } },
            },
            {
                id: 'role',
                header: t('colRole'),
                accessorKey: 'role',
                cell: ({ row }) => {
                    const m = row.original;
                    if (editingRoleId === m.id) {
                        return (
                            <div className="space-y-1">
                                <div className="flex items-center gap-1">
                                    <Combobox
                                        hideSearch
                                        id={`role-select-${m.id}`}
                                        selected={roleOptions.find(o => o.value === pendingRole) ?? null}
                                        setSelected={(opt) => setPendingRole(opt?.value ?? pendingRole)}
                                        options={roleOptions}
                                        matchTriggerWidth
                                        buttonProps={{ className: 'text-xs py-1 px-2 w-full sm:w-28' }}
                                    />
                                    <Button
                                        variant="secondary"
                                        size="xs"
                                        onClick={() => handleRoleChange(m.id)}
                                        disabled={changingRole}
                                        loading={changingRole}
                                        id={`role-save-${m.id}`}
                                    >
                                        {t('save')}
                                    </Button>
                                    <Button
                                        variant="secondary"
                                        size="xs"
                                        onClick={() => setEditingRoleId(null)}
                                        icon={<XCircle className="w-3.5 h-3.5" />}
                                    />
                                </div>
                                {customRoles.length > 0 && (
                                    <Combobox
                                        hideSearch
                                        id={`custom-role-select-${m.id}`}
                                        selected={customRoles.map(cr => ({ value: cr.id, label: cr.name })).find(o => o.value === (pendingCustomRoleId ?? '')) ?? null}
                                        setSelected={(opt) => setPendingCustomRoleId(opt?.value || null)}
                                        options={customRoles.map(cr => ({ value: cr.id, label: cr.name }))}
                                        placeholder={t('noCustomRole')}
                                        matchTriggerWidth
                                        buttonProps={{ className: 'text-xs py-1 px-2 w-full sm:w-48' }}
                                    />
                                )}
                            </div>
                        );
                    }
                    return (
                        <div className="flex items-center gap-1 flex-wrap">
                            <Tooltip
                                content={t('clickToChangeRole')}
                                disabled={m.status !== 'ACTIVE'}
                            >
                                <button
                                    type="button"
                                    className={cn(
                                        statusBadgeVariants({ variant: ROLE_VARIANT[m.role] || 'neutral' }),
                                        'cursor-pointer hover:opacity-80 transition',
                                    )}
                                    onClick={(e) => {
                                        e.stopPropagation();
                                        if (m.status === 'ACTIVE') {
                                            setEditingRoleId(m.id);
                                            setPendingRole(m.role);
                                            setPendingCustomRoleId(m.customRoleId);
                                        }
                                    }}
                                    id={`role-badge-${m.id}`}
                                >
                                    {roleLabel(m.role)}
                                    {m.status === 'ACTIVE' && <ChevronDown className="w-3.5 h-3.5 ml-0.5" />}
                                </button>
                            </Tooltip>
                            {m.customRole && (
                                <Tooltip
                                    title={t('customRole')}
                                    content={m.customRole.name}
                                >
                                    <span className="inline-flex items-center rounded-md px-2 py-1 text-[10px] font-medium bg-bg-info text-content-info border border-border-info cursor-help">
                                        {m.customRole.name}
                                    </span>
                                </Tooltip>
                            )}
                        </div>
                    );
                },
                meta: { mobileCard: { slot: 'meta', label: t('colRole') } },
            },
            {
                id: 'status',
                header: t('colStatus'),
                accessorKey: 'status',
                cell: ({ row }) => (
                    <StatusBadge variant={STATUS_VARIANT[row.original.status] || 'neutral'} icon={null} size="sm">
                        {statusLabel(row.original.status)}
                    </StatusBadge>
                ),
                meta: { mobileCard: { slot: 'status' } },
            },
            {
                id: 'sessions',
                header: t('colSessions'),
                accessorFn: (m) => m.activeSessionCount ?? 0,
                cell: ({ row }) => {
                    const m = row.original;
                    const count = m.activeSessionCount ?? 0;
                    return (
                        <button
                            type="button"
                            onClick={(e) => {
                                e.stopPropagation();
                                void openSessionsModal(m);
                            }}
                            className={cn(
                                'inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium border transition-colors',
                                count > 0
                                    ? 'bg-bg-success text-content-success border-border-success hover:bg-bg-success'
                                    : 'bg-bg-muted text-content-subtle border-border-subtle hover:bg-bg-muted',
                            )}
                            id={`sessions-count-${m.id}`}
                            aria-label={t('viewSessionsAria', { count, email: m.user.email })}
                        >
                            <Monitor className="w-3.5 h-3.5" />
                            {count}
                        </button>
                    );
                },
            },
            {
                id: 'joined',
                header: t('colJoined'),
                accessorKey: 'createdAt',
                cell: ({ row }) => (
                    <span className="text-content-subtle">{formatDate(row.original.createdAt)}</span>
                ),
            },
            {
                // Canonical DataTable utility id — pins the column right +
                // suppresses truncation/resize like `select`.
                id: 'menu',
                header: '',
                cell: ({ row }) => (
                    <MemberRowActions
                        member={row.original}
                        onChangeRole={(m) => {
                            setEditingRoleId(m.id);
                            setPendingRole(m.role);
                            setPendingCustomRoleId(m.customRoleId);
                        }}
                        onViewSessions={(m) => void openSessionsModal(m)}
                        onCertificates={(m) => openCertsModal(m)}
                        onDeactivate={(m) => setPendingConfirm({ kind: 'deactivate', membershipId: m.id, email: m.user.email })}
                        onReactivate={(m) => void handleReactivate(m.id, m.user.email)}
                        onRemove={(m) => handleRemove(m.id, m.user.email)}
                    />
                ),
                meta: { mobileCard: { slot: 'actions' } },
            },
        ]),
        // Re-derive columns when any state used inline by the cells
        // changes — otherwise the inline edit row's combobox would
        // render with a stale selection. Row-action menus own their own
        // open state now, so openMenuId is no longer a dependency.
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [editingRoleId, pendingRole, pendingCustomRoleId, changingRole, customRoles],
    );

    // ─── Invites DataTable columns ───
    const inviteColumns = useMemo(
        () => createColumns<Invite>([
            {
                id: 'email',
                header: t('colEmail'),
                accessorKey: 'email',
                cell: ({ row }) => (
                    <span className="text-sm text-content-emphasis">{row.original.email}</span>
                ),
            },
            {
                id: 'role',
                header: t('colRole'),
                accessorKey: 'role',
                cell: ({ row }) => (
                    <StatusBadge variant={ROLE_VARIANT[row.original.role] || 'neutral'} icon={null}>
                        {tEnum.has(`role.${row.original.role}`) ? tEnum(`role.${row.original.role}`) : row.original.role}
                    </StatusBadge>
                ),
            },
            {
                id: 'invitedBy',
                header: t('colInvitedBy'),
                accessorFn: (i) => i.invitedBy?.name ?? '—',
                cell: ({ row }) => (
                    <span className="text-content-muted">{row.original.invitedBy?.name || '—'}</span>
                ),
            },
            {
                id: 'expires',
                header: t('colExpires'),
                accessorKey: 'expiresAt',
                cell: ({ row }) => (
                    <span className="text-content-subtle">{formatDate(row.original.expiresAt)}</span>
                ),
            },
            {
                // The column this table never had (#3464). A burnt invite used
                // to leave the list entirely and a bounced one looked exactly
                // like an unopened one, so the two states the admin most needs
                // — "it was refused" and "it never arrived" — were both
                // invisible on this screen.
                id: 'inviteStatus',
                header: t('colStatus'),
                accessorFn: (i) => i.status ?? 'PENDING',
                cell: ({ row }) => {
                    // ONE badge, variant and label derived — not three
                    // returns. `badge-density` caps a file at four
                    // `StatusBadge` uses and says why: "premium products lean
                    // on ONE loud badge per row". Three branches each
                    // rendering their own took this file to five, and the
                    // budget was the right objection rather than a number to
                    // raise — a single element reads the same on screen and
                    // puts the three states beside each other where a reader
                    // can see that they are exclusive.
                    const { variant, key } = inviteStatusBadge(row.original);
                    return (
                        <StatusBadge variant={variant} icon={null}>
                            {t(key)}
                        </StatusBadge>
                    );
                },
            },
        ]),
        [formatDate, t, tEnum],
    );

    // ─── Loading state ───
    if (loading) {
        return (
            <div className="space-y-section animate-fadeIn">
                <PageBreadcrumbs
                    items={[
                        { label: t('breadcrumbDashboard'), href: tenantHref('/dashboard') },
                        { label: t('breadcrumbAdmin'), href: tenantHref('/admin') },
                        { label: t('breadcrumbMembers') },
                    ]}
                    className="mb-1"
                />
                <Heading level={2} className="flex items-center gap-tight">
                    <Users className="w-6 h-6 text-[var(--brand-default)]" />
                    {t('loading')}
                </Heading>
                <Card className="space-y-default">
                    <Skeleton className="h-4 w-1/3" />
                    <Skeleton className="h-4 w-2/3" />
                    <Skeleton className="h-4 w-1/2" />
                </Card>
            </div>
        );
    }

    return (
        <div className="space-y-section animate-fadeIn">
            {/* Header */}
            <div className="flex items-center justify-between flex-wrap gap-default">
                <div>
                    <Heading level={1} className="flex items-center gap-tight">
                        <Users className="w-6 h-6 text-[var(--brand-default)]" />
                        {t('heading')}
                    </Heading>
                    <p className="text-sm text-content-muted mt-1">
                        {t('activeMembers', { count: members.filter(m => m.status === 'ACTIVE').length })}
                        {invites.length > 0 && t('pendingInvitesSuffix', { count: invites.length })}
                    </p>
                </div>
                <Button
                    variant="primary"
                    onClick={() => setShowInvite(true)}
                    icon={<UserPlus className="w-3.5 h-3.5" />}
                    id="invite-member-btn"
                >
                    {t('inviteMember')}
                </Button>
            </div>

            {/* Messages */}
            {error && (
                <InlineNotice
                    variant="error"
                    id="members-error"
                    onDismiss={() => setError(null)}
                >
                    {error}
                </InlineNotice>
            )}
            {success && (
                <InlineNotice
                    variant="success"
                    id="members-success"
                    onDismiss={() => setSuccess(null)}
                >
                    {success}
                </InlineNotice>
            )}

            {/* Invite Form */}
            {showInvite && (
                <div className={cn(cardVariants(), 'border border-[var(--brand-default)]/30')} id="invite-form">
                    <Heading level={3} className="mb-4">{t('inviteNewMember')}</Heading>
                    <FilledByAssistant shown={inviteFilled} />
                    <div className="flex gap-compact items-end flex-wrap">
                        <div className="flex-1 min-w-[200px]">
                            <label className="text-xs text-content-muted uppercase tracking-wider mb-1 block">
                                {t('emailAddress')}
                            </label>
                            <input
                                id="invite-email-input"
                                type="email"
                                value={inviteEmail}
                                onChange={(e) => setInviteEmail(e.target.value)}
                                placeholder={t('emailPlaceholder')}
                                className="input w-full"
                                autoFocus
                            />
                        </div>
                        <div className="w-full sm:w-40">
                            <label className="text-xs text-content-muted uppercase tracking-wider mb-1 block">
                                {t('roleLabel')}
                            </label>
                            <Combobox
                                hideSearch
                                id="invite-role-select"
                                selected={roleOptions.find(o => o.value === inviteRole) ?? null}
                                setSelected={(opt) => setInviteRole(opt?.value ?? 'READER')}
                                options={roleOptions}
                                matchTriggerWidth
                            />
                        </div>
                        <Button
                            variant="primary"
                            onClick={handleInvite}
                            disabled={inviting || !inviteEmail.trim()}
                            loading={inviting}
                            icon={<Mail className="w-3.5 h-3.5" />}
                            id="send-invite-btn"
                        >
                            {t('sendInvite')}
                        </Button>
                        <Button
                            variant="secondary"
                            onClick={() => { setShowInvite(false); setInviteEmail(''); setInviteFilled(false); }}
                        >
                            {t('cancel')}
                        </Button>
                    </div>
                    {/* #3463, owner 2026-12-08: only a mechanisator gets in
                        without a key. Said where the role is picked, so the
                        person inviting knows to send one too. */}
                    {inviteRole !== 'MECHANISATOR' && (
                        <p className="mt-2 text-xs text-content-muted">{t('inviteNeedsKey')}</p>
                    )}
                </div>
            )}

            {/* R14-PR7 — standalone "Search members" input retired.
                Find a specific member via the global command palette
                (⌘K) or scroll the list. If granular filtering becomes
                load-bearing here, adopt FilterToolbar — never
                reintroduce a hand-rolled `<input>` per CLAUDE.md
                filter strategy. */}

            {/* Members DataTable (Epic 48 migration).
                R13-PR5 — the outer `cardVariants({ density: 'none' })`
                wrapper was dropped so the DataTable primitive's own
                `bg-bg-default rounded-lg border-border-subtle` card
                is the only one (matches Practices list visually). */}
            <div id="members-table-card">
                {filteredMembers.length === 0 ? (
                    <EmptyState
                        icon={Users}
                        title={t('noMembersYet')}
                    />
                ) : (
                    <DataTable
                        data={filteredMembers}
                        columns={memberColumns}
                        getRowId={(m) => m.id}
                        mobileFallback="card"
                        batchActions={[
                            {
                                label: t('deactivate'),
                                icon: <UserMinus className="w-3.5 h-3.5" />,
                                onClick: (rows) =>
                                    void handleBulkDeactivate(rows.map((r) => r.original.id)),
                            },
                            removeBulkAction,
                        ]}
                        emptyState={t('noMembers')}
                        resourceName={(p) => (p ? t('memberPlural') : t('memberSingular'))}
                        data-testid="members-table"
                    />
                )}
                {removeBulkDialog}
            </div>

            {/* Pending Invites DataTable */}
            {invites.length > 0 && (
                <div>
                    <Heading level={2} className="mb-3">{t('pendingInvitations')}</Heading>
                    <div id="invites-table-card">
                        <DataTable
                            data={invites}
                            columns={inviteColumns}
                            getRowId={(i) => i.id}
                            batchActions={[inviteBulkAction]}
                            emptyState={t('noPendingInvites')}
                            resourceName={(p) => (p ? t('invitePlural') : t('inviteSingular'))}
                            data-testid="invites-table"
                        />
                    </div>
                    {inviteRevokeDialog}
                </div>
            )}

            {/* Epic C.3 — sessions modal (Epic 54 Modal primitive) */}
            <Modal
                showModal={sessionsModalUser !== null}
                setShowModal={(open) => {
                    if (!open) closeSessionsModal();
                }}
                size="lg"
                title={sessionsModalUser
                    ? t('sessionsFor', { name: sessionsModalUser.user.name || sessionsModalUser.user.email })
                    : t('sessions')}
                description={t('sessionsModalDesc')}
            >
                <Modal.Header
                    title={sessionsModalUser
                        ? t('sessionsFor', { name: sessionsModalUser.user.name || sessionsModalUser.user.email })
                        : t('sessions')}
                    description={memberSessions.length === 0 && !sessionsLoading
                        ? t('noActiveSessionsShort')
                        : t('activeSessionsCount', { count: memberSessions.length })}
                />
                <Modal.Body>
                    {sessionsLoading ? (
                        <ul className="space-y-tight" aria-busy="true" aria-label={t('loadingSessions')}>
                            {Array.from({ length: 3 }).map((_, i) => (
                                <li
                                    key={i}
                                    className="border border-border-subtle rounded-md p-3 flex items-start justify-between gap-compact"
                                >
                                    <div className="min-w-0 flex-1 space-y-tight">
                                        <Skeleton className="h-4 w-2/3" />
                                        <Skeleton className="h-3 w-1/2" />
                                    </div>
                                    <SkeletonButton className="h-6 w-16" />
                                </li>
                            ))}
                        </ul>
                    ) : memberSessions.length === 0 ? (
                        <EmptyState
                            icon={Monitor}
                            title={t('noActiveSessions')}
                            description={t('noActiveSessionsDesc')}
                        />
                    ) : (
                        <ul className="space-y-tight" id="sessions-list">
                            {memberSessions.map((s) => (
                                <li
                                    key={s.sessionId}
                                    className="border border-border-subtle rounded-md p-3 flex items-start justify-between gap-compact"
                                    data-session-id={s.sessionId}
                                >
                                    <div className="min-w-0 flex-1">
                                        <p className="text-sm font-medium text-content-emphasis truncate">
                                            {s.userAgent || t('unknownDevice')}
                                        </p>
                                        <p className="text-xs text-content-muted mt-0.5">
                                            {t('ipLastActive', { ip: s.ipAddress || '—', date: formatDate(s.lastActiveAt) })}
                                        </p>
                                        <p className="text-[10px] text-content-subtle mt-0.5 font-mono break-all">
                                            {s.sessionId}
                                        </p>
                                    </div>
                                    <Button
                                        variant="secondary"
                                        size="xs"
                                        onClick={() => setPendingConfirm({ kind: 'revokeSession', sessionId: s.sessionId })}
                                        disabled={revokingSessionId === s.sessionId}
                                        id={`revoke-session-${s.sessionId}`}
                                    >
                                        {revokingSessionId === s.sessionId ? t('revoking') : t('revoke')}
                                    </Button>
                                </li>
                            ))}
                        </ul>
                    )}
                </Modal.Body>
            </Modal>

            {/* БАБХ farm-record — plant-protection certificates modal */}
            <Modal
                showModal={certsModalMember !== null}
                setShowModal={(open) => { if (!open) closeCertsModal(); }}
                size="md"
                title={t('certificatesTitle')}
                description={t('certificatesDesc')}
            >
                <Modal.Header
                    title={certsModalMember
                        ? t('certificatesForMember', { name: certsModalMember.user.name || certsModalMember.user.email })
                        : t('certificatesTitle')}
                    description={t('certificatesEditableNote')}
                />
                <Modal.Body>
                    <div className="space-y-default">
                        <FilledByAssistant shown={certsFilled} />
                        <FormField
                            label={t('certApplicatorLabel')}
                            explains={t('certApplicatorHint')}
                        >
                            <Input
                                value={certApplicator}
                                onChange={(e) => setCertApplicator(e.target.value)}
                                id="cert-applicator-input"
                            />
                        </FormField>
                        <FormField label={t('certUntilLabel')} explains={t('certUntilHint')}>
                            <DatePicker value={certUntil} onChange={setCertUntil} id="cert-until-input" />
                        </FormField>
                        <FormField label={t('certAgronomistNameLabel')}>
                            <Input
                                value={certAgronomistName}
                                onChange={(e) => setCertAgronomistName(e.target.value)}
                                id="cert-agronomist-name-input"
                            />
                        </FormField>
                        <FormField label={t('certAgronomistNoLabel')}>
                            <Input
                                value={certAgronomistNo}
                                onChange={(e) => setCertAgronomistNo(e.target.value)}
                                id="cert-agronomist-no-input"
                            />
                        </FormField>
                        <div className="flex justify-end gap-tight">
                            <Button
                                variant="secondary"
                                onClick={closeCertsModal}
                                disabled={savingCerts}
                                id="cert-cancel-btn"
                            >
                                {t('cancel')}
                            </Button>
                            <Button
                                variant="primary"
                                onClick={handleSaveCerts}
                                disabled={savingCerts}
                                loading={savingCerts}
                                id="cert-save-btn"
                            >
                                {t('saveCertificates')}
                            </Button>
                        </div>
                    </div>
                </Modal.Body>
            </Modal>
            {/* #2209. Rendered at PAGE level, not inside the sessions modal
                that the revoke button lives in: two sibling Radix dialogs
                stack and the newer one takes focus, whereas nesting one
                overlay's root inside another's body puts two focus traps in
                the same subtree. `OverlayDepthProvider` exists for the
                popover-inside-a-sheet case, not for this one.

                Both are ConfirmDialogs rather than undo toasts because
                neither is undoable: a deactivated member loses access at
                once, and a revoked session cannot be un-revoked. */}
            {pendingConfirm ? (
                <ConfirmDialog
                    showModal
                    setShowModal={() => setPendingConfirm(null)}
                    // Tone by KIND, because the two differ in reversibility and
                    // `confirm-dialog.tsx` defines the tones by exactly that:
                    // `danger` is "irreversible destructive", `warning` is
                    // "significant consequence".
                    //
                    // Revoking a session cannot be undone. Deactivating a
                    // member CAN — there is a `/reactivate` route and a
                    // «Реактивирай» button in this very table — so `danger`
                    // overstated it. `destructive-vocabulary` is what surfaced
                    // this: it requires a danger-tone dialog to carry one of
                    // Delete / Remove / Revoke / Discard / Archive / Unlink /
                    // Detach / Reject, and "Deactivate" is on none of those
                    // lists because deactivation is not destruction.
                    tone={pendingConfirm.kind === 'deactivate' ? 'warning' : 'danger'}
                    title={
                        pendingConfirm.kind === 'deactivate'
                            ? t('confirmDeactivateTitle', { email: pendingConfirm.email })
                            : t('confirmRevokeSessionTitle')
                    }
                    description={
                        pendingConfirm.kind === 'deactivate'
                            ? t('confirmDeactivate', { email: pendingConfirm.email })
                            : t('confirmRevokeSession')
                    }
                    confirmLabel={
                        pendingConfirm.kind === 'deactivate' ? t('deactivate') : t('revoke')
                    }
                    onConfirm={async () => {
                        const pending = pendingConfirm;
                        setPendingConfirm(null);
                        if (pending.kind === 'deactivate') {
                            await handleDeactivate(pending.membershipId, pending.email);
                        } else {
                            await handleRevokeSession(pending.sessionId);
                        }
                    }}
                />
            ) : null}
        </div>
    );
}
