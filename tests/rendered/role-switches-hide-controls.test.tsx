/**
 * A control a custom role has switched off is not offered.
 *
 * The server refuses these with 403 `ROLE_PERMISSION_WITHHELD`; the screens
 * gated on `canWrite` alone, so the button was drawn and then refused. Every
 * absence below is paired with the same screen under the full grid, because an
 * absence alone is also what a component that never rendered looks like.
 */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render, screen } from '@testing-library/react';
import * as React from 'react';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getPermissionsForRole, type PermissionSet } from '@/lib/permissions';
import { setViewport, restoreViewport, type Viewport } from './viewport';

const ME = 'user-me';

jest.mock('next/navigation', () => ({
    useRouter: () => ({ push: jest.fn(), replace: jest.fn(), prefetch: jest.fn(), refresh: jest.fn() }),
    usePathname: () => '/t/acme/evidence',
    useSearchParams: () => new URLSearchParams(),
    useParams: () => ({ tenantSlug: 'acme', id: 'entry-1' }),
}));

let mockGrid: PermissionSet;
jest.mock('@/lib/tenant-context-provider', () => ({
    useTenantApiUrl: () => (p: string) => `/api/t/acme${p}`,
    useTenantHref: () => (p: string) => `/t/acme${p}`,
    usePermissions: () => mockGrid,
    useTenantContext: () => ({
        tenantId: 't1',
        tenantSlug: 'acme',
        role: 'EDITOR',
        permissions: { canRead: true, canWrite: true, canAdmin: false, canAudit: false, canExport: true },
        appPermissions: mockGrid,
    }),
}));

let mockData: Record<string, unknown> = {};
jest.mock('@/lib/hooks/use-tenant-swr', () => ({
    useTenantSWR: (key: string | null) => ({
        data: key ? Object.entries(mockData).find(([k]) => key.startsWith(k))?.[1] : undefined,
        error: undefined,
        isLoading: false,
        mutate: jest.fn(),
    }),
    usePrefetchTenant: () => () => {},
}));
jest.mock('@/lib/offline/use-offline-sync', () => ({
    useOfflineSync: () => ({
        online: true, pending: 0, readable: true, queueGrowing: false,
        foreign: 0, durability: null, submit: jest.fn(), flush: jest.fn(),
    }),
}));
jest.mock('@/lib/security/sanitize', () => ({
    sanitizePlainText: (v: string) => v,
    sanitizeRichTextHtml: (v: string) => v,
}));
jest.mock('@/components/layout/use-calendar-badge', () => ({ useCalendarBadge: () => undefined }));
// Each has its own suite, and each brings a query client or a map with it.
jest.mock('@/components/ui/map/FieldOperationPanel', () => ({ FieldOperationPanel: () => null }));
jest.mock('@/components/ui/user-combobox', () => ({ UserCombobox: () => <div data-testid="user-combobox" /> }));
jest.mock('@/app/t/[tenantSlug]/(app)/evidence/UploadEvidenceModal', () => ({ UploadEvidenceModal: () => null }));
jest.mock('@/app/t/[tenantSlug]/(app)/evidence/EvidenceDetailSheet', () => ({ EvidenceDetailSheet: () => null }));
jest.mock('@/app/t/[tenantSlug]/(app)/evidence/EditEvidenceModal', () => ({ EditEvidenceModal: () => null }));
jest.mock('@/app/t/[tenantSlug]/(app)/journal/JournalEntryModal', () => ({ JournalEntryModal: () => null }));

import { FarmTasksClient } from '@/app/t/[tenantSlug]/(app)/farm-tasks/FarmTasksClient';
import { FarmTaskDetailClient } from '@/app/t/[tenantSlug]/(app)/farm-tasks/[taskId]/FarmTaskDetailClient';
import { EvidenceClient } from '@/app/t/[tenantSlug]/(app)/evidence/EvidenceClient';
import { SeasonsClient } from '@/app/t/[tenantSlug]/(app)/planning/seasons/SeasonsClient';
import JournalDetailPage from '@/app/t/[tenantSlug]/(app)/journal/[id]/page';
import { useNavSections } from '@/components/layout/SidebarNav';

/** The EDITOR grid with the named switches turned off. */
function gridWithout(...off: string[]): PermissionSet {
    const grid = JSON.parse(JSON.stringify(getPermissionsForRole('EDITOR'))) as PermissionSet;
    for (const key of off) {
        const [domain, action] = key.split('.');
        (grid[domain as keyof PermissionSet] as Record<string, boolean>)[action] = false;
    }
    return grid;
}
const has = (id: string) => document.getElementById(id) !== null;
const show = (ui: React.ReactElement) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <TooltipProvider>{ui}</TooltipProvider>
        </QueryClientProvider>,
    );

const task = (id: string, assignee: string | null) => ({
    id, key: null, title: `Task ${id}`, type: 'FARM_TASK', status: 'OPEN', severity: 'MEDIUM', priority: 'P2',
    dueAt: null, createdAt: '2026-03-04T08:00:00.000Z', createdByUserId: ME, assigneeUserId: assignee,
    assignee: assignee ? { id: assignee, name: 'Someone', email: 's@example.test' } : null,
    metadataJson: { farmTaskType: 'nope' }, links: [], comments: [],
});

describe.each<Viewport>(['mobile', 'desktop'])('switched-off controls (%s)', (viewport) => {
    beforeEach(() => {
        setViewport(viewport);
        mockGrid = gridWithout();
        mockData = {};
    });
    afterEach(restoreViewport);

    describe('the task list', () => {
        const mount = () => {
            mockData = { '/farm-tasks': [task('mine', ME), task('theirs', 'other')] };
            show(<FarmTasksClient tenantSlug="acme" currentUserId={ME} />);
        };

        it('offers everything under the full grid', () => {
            mount();
            expect(has('new-farm-task-btn')).toBe(true);
            expect(has('mark-done-mine')).toBe(true);
            expect(has('mark-done-theirs')).toBe(true);
        });

        it('drops «add» with tasks.create off', () => {
            mockGrid = gridWithout('tasks.create');
            mount();
            expect(has('new-farm-task-btn')).toBe(false);
            expect(has('mark-done-theirs')).toBe(true);
        });

        it('keeps «mark done» on the assignee\'s own task with tasks.edit off', () => {
            mockGrid = gridWithout('tasks.edit');
            mount();
            expect(has('mark-done-theirs')).toBe(false);
            expect(has('mark-done-mine')).toBe(true);
        });
    });

    describe('the task page', () => {
        const mount = (assignee: string | null) => {
            mockData = { '/tasks/task-1': task('task-1', assignee) };
            show(<FarmTaskDetailClient tenantSlug="acme" taskId="task-1" currentUserId={ME} />);
        };
        const controls = ['task-edit-button', 'task-status-select', 'mark-done-btn', 'assign-task-btn'];

        it('offers everything under the full grid', () => {
            mount('other');
            expect(controls.filter(has)).toEqual(controls);
            expect(screen.queryByRole('tab', { name: /evidence/i })).not.toBeNull();
        });

        it('drops edit and status with tasks.edit off', () => {
            mockGrid = gridWithout('tasks.edit');
            mount('other');
            expect(controls.filter(has)).toEqual(['assign-task-btn']);
        });

        it('leaves the assignee their own status change', () => {
            mockGrid = gridWithout('tasks.edit');
            mount(ME);
            expect(controls.filter(has)).toEqual(['task-status-select', 'mark-done-btn', 'assign-task-btn']);
        });

        it('drops the assignment card with tasks.assign off', () => {
            mockGrid = gridWithout('tasks.assign');
            mount('other');
            expect(has('assign-task-btn')).toBe(false);
            expect(has('task-edit-button')).toBe(true);
        });

        it('drops the evidence tab with evidence.view off', () => {
            mockGrid = gridWithout('evidence.view');
            mount('other');
            expect(screen.queryByRole('tab', { name: /evidence/i })).toBeNull();
            expect(screen.queryByRole('tab', { name: /comments/i })).not.toBeNull();
        });
    });

    describe('the evidence library', () => {
        const mount = (canAdmin: boolean, switchedOff?: { upload: boolean; edit: boolean; download: boolean }) => {
            const row = (id: string, status: string) => ({
                id, title: id, type: 'FILE', fileRecordId: `f-${id}`, status, isArchived: false,
                createdAt: '2026-03-04T08:00:00.000Z', updatedAt: '2026-03-04T08:00:00.000Z',
            });
            const rows = [row('draft', 'DRAFT'), row('sent', 'SUBMITTED')];
            mockData = { '/evidence': { rows, truncated: false } };
            const words = ['title', 'listDescription', 'evidenceItems', 'evidenceTitle', 'type', 'practice', 'status',
                'ownerLabel', 'noEvidence', 'submitForReview', 'approveEvidence', 'rejectEvidence', 'addEvidence',
                'createEvidence', 'content', 'contentPlaceholder', 'draft', 'submitted', 'approved', 'rejected', 'none',
                'cancel', 'actions'];
            type Props = React.ComponentProps<typeof EvidenceClient>;
            show(
                <EvidenceClient
                    initialEvidence={rows}
                    tenantSlug="acme"
                    permissions={{ canRead: true, canWrite: true, canAdmin, canAudit: false, canExport: true }}
                    switchedOff={switchedOff}
                    translations={Object.fromEntries(words.map((w) => [w, w])) as unknown as Props['translations']}
                />,
            );
        };
        const button = (name: string) => screen.queryAllByRole('button', { name }).length > 0;

        it('offers an editor the work but not the approval', () => {
            mount(false);
            expect(has('add-evidence-btn')).toBe(true);
            expect(button('submitForReview')).toBe(true);
            expect(button('approveEvidence')).toBe(false);
        });

        it('offers an administrator the approval', () => {
            mount(true);
            expect(button('approveEvidence')).toBe(true);
            // Icon columns exist in the table only; the phone's cards omit them.
            if (viewport === 'desktop') {
                expect(has('edit-evidence-draft')).toBe(true);
                expect(has('download-draft')).toBe(true);
            }
        });

        it('drops each control its switch covers', () => {
            mount(true, { upload: true, edit: true, download: true });
            expect(has('add-evidence-btn')).toBe(false);
            expect(button('submitForReview')).toBe(false);
            expect(button('approveEvidence')).toBe(false);
            expect(has('edit-evidence-draft')).toBe(false);
            expect(has('download-draft')).toBe(false);
            // The rows themselves are still there.
            expect(screen.getAllByText('draft').length).toBeGreaterThan(0);
        });
    });

    describe('a journal entry', () => {
        const mount = (answer: { mayEdit?: boolean; mayDelete?: boolean; fieldOperation?: object }) => {
            mockData = {
                '/journal/entry-1': {
                    id: 'entry-1', type: 'OBSERVATION', title: 'Scouted', status: 'DONE', version: 1,
                    occurredAt: '2026-09-01T00:00:00.000Z', notes: null, quantities: [], locations: [],
                    equipment: [], files: [], costAmount: null, ...answer,
                },
                '/': [],
            };
            show(<JournalDetailPage />);
        };

        it.each([
            ['the caller may change it', { mayEdit: true, mayDelete: true }, [true, true]],
            ['somebody else recorded it', { mayEdit: false, mayDelete: false }, [false, false]],
            ['only the deletion is refused', { mayEdit: true, mayDelete: false }, [true, false]],
            ['a cached payload has no answer', {}, [true, true]],
        ])('%s', (_name, answer, [edit, del]) => {
            mount(answer);
            expect(has('journal-title-heading')).toBe(true);
            expect(has('edit-journal-btn')).toBe(edit);
            expect(has('delete-journal-btn')).toBe(del);
        });

        it.each([[[], true], [['reports.export'], false]])('the diary PDF, with %j off', (off, offered) => {
            mockGrid = gridWithout(...off);
            mount({ fieldOperation: { id: 'op-1' } });
            expect(has('journal-title-heading')).toBe(true);
            expect(has('journal-dnevnik-btn')).toBe(offered);
        });
    });

    // The row's icons exist in the table only; the phone's cards omit them.
    (viewport === 'desktop' ? it : it.skip).each([[[], true], [['reports.export'], false]])(
        'the season diary, with %j off', (off, offered) => {
            mockGrid = gridWithout(...off);
            const season = { id: 's1', name: 'Season 1', status: 'ACTIVE', startDate: '2025-10-01', endDate: '2026-09-30' };
            mockData = { '/planning/seasons': [season] };
            show(<SeasonsClient initialSeasons={[season]} tenantSlug="acme" permissions={{ canWrite: true }} />);
            expect(screen.getByText('Season 1')).toBeInTheDocument();
            expect(screen.queryByTestId('season-diary-s1') !== null).toBe(offered);
        },
    );

    it('the sidebar follows documents.view', () => {
        function Probe() {
            return <p data-testid="nav">{useNavSections().flatMap((s) => s.items.map((i) => i.href)).join(' ')}</p>;
        }
        const { unmount } = render(<Probe />);
        expect(screen.getByTestId('nav').textContent).toContain('/t/acme/documents');
        unmount();
        mockGrid = gridWithout('documents.view');
        render(<Probe />);
        expect(screen.getByTestId('nav').textContent).not.toContain('/t/acme/documents');
        expect(screen.getByTestId('nav').textContent).toContain('/t/acme/knowledge');
    });
});
