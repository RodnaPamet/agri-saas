'use client';

/**
 * The task library (agri-saas #3656; owner, 2026-12-21): the + on «Задачи»
 * opens this first. «Празна задача» sits ABOVE the list (owner: «new task is
 * not beneath the standard task list, but above it»), then the farm's own
 * templates («Запази като шаблон»), then the 50 standard tasks, most used
 * first. Choosing one hands it to the new-task form, filled; nothing is
 * created here. A farm template can be deleted from here, behind the Epic 67
 * undo toast.
 */
import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { IconAction } from '@/components/ui/icon-action';
import { Trash } from '@/components/ui/icons/nucleo';
import { useToastWithUndo } from '@/components/ui/hooks';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { useTenantApiUrl } from '@/lib/tenant-context-provider';
import { cn } from '@/lib/cn';

export interface LibraryTask {
    key: string;
    rank: number;
    farmTaskType: string;
    operationType: 'SPRAY' | 'FERTILIZE' | 'SEED' | null;
    title: { bg: string; en: string };
    description: { bg: string; en: string };
}

export interface OwnTemplate {
    id: string;
    farmTaskType: string;
    operationType: 'SPRAY' | 'FERTILIZE' | 'SEED' | 'OTHER' | null;
    title: string;
    description: string | null;
}

interface TaskLibrary {
    standard: LibraryTask[];
    own: OwnTemplate[];
}

/** What the new-task form is filled from, whichever kind was chosen. */
export interface ChosenTask {
    title: string;
    farmTaskType: string;
    description: string | null;
}

export interface TaskLibraryModalProps {
    open: boolean;
    setOpen: Dispatch<SetStateAction<boolean>>;
    /** `null` is «Празна задача». */
    onChoose: (task: ChosenTask | null) => void;
}

export function TaskLibraryModal({ open, setOpen, onChoose }: TaskLibraryModalProps) {
    const t = useTranslations('taskLibrary');
    const locale = useLocale() === 'bg' ? 'bg' : 'en';
    const apiUrl = useTenantApiUrl();
    const triggerUndoToast = useToastWithUndo();
    const { data, error, mutate } = useTenantSWR<TaskLibrary>(open ? '/task-templates' : null);
    const [query, setQuery] = useState('');

    const q = query.trim().toLocaleLowerCase(locale);
    const shown = useMemo(() => {
        const all = data?.standard ?? [];
        if (!q) return all;
        return all.filter((task) => task.title[locale].toLocaleLowerCase(locale).includes(q));
    }, [data, q, locale]);
    const own = useMemo(() => {
        const all = data?.own ?? [];
        if (!q) return all;
        return all.filter((template) => template.title.toLocaleLowerCase(locale).includes(q));
    }, [data, q, locale]);

    const remove = (template: OwnTemplate) => {
        if (!data) return;
        const previous = data;
        void mutate({ ...data, own: data.own.filter((row) => row.id !== template.id) }, { revalidate: false });
        triggerUndoToast({
            message: t('ownDeleted', { title: template.title }),
            undoMessage: t('undo'),
            action: async () => {
                const res = await fetch(apiUrl(`/task-templates/${template.id}`), { method: 'DELETE' });
                if (!res.ok) throw new Error('Delete template failed');
            },
            undoAction: () => { void mutate(previous, { revalidate: false }); },
            onError: () => { void mutate(previous, { revalidate: false }); },
        });
    };

    const choose = (task: ChosenTask | null) => {
        setOpen(false);
        setQuery('');
        onChoose(task);
    };

    return (
        <Modal showModal={open} setShowModal={setOpen} size="lg" title={t('title')} isDirty={false}>
            <Modal.Header title={t('title')} />
            <Modal.Body>
                <div className="space-y-default">
                    <button
                        type="button"
                        id="task-library-empty"
                        onClick={() => choose(null)}
                        className="w-full rounded-lg border border-border-subtle p-default text-left hover:bg-bg-muted"
                    >
                        <span className="block font-medium text-content-emphasis">{t('empty')}</span>
                        <span className="block text-sm text-content-muted">{t('emptyHint')}</span>
                    </button>
                    <Input
                        id="task-library-search"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={t('search')}
                        aria-label={t('search')}
                    />
                    {own.length > 0 && (
                        <>
                            <p className="text-xs font-semibold uppercase tracking-wide text-content-muted">{t('own')}</p>
                            <ul className="divide-y divide-border-subtle" id="task-library-own">
                                {own.map((template) => (
                                    <li key={template.id} className="flex items-center gap-compact">
                                        <button
                                            type="button"
                                            onClick={() => choose(template)}
                                            className="min-w-0 flex-1 py-tight text-left hover:bg-bg-muted/50"
                                            data-template-id={template.id}
                                        >
                                            <span className="block font-medium text-content-emphasis">{template.title}</span>
                                            {template.description && (
                                                <span className="block truncate text-sm text-content-muted">{template.description}</span>
                                            )}
                                        </button>
                                        <IconAction
                                            label={t('ownDelete', { title: template.title })}
                                            icon={<Trash />}
                                            onClick={() => remove(template)}
                                        />
                                    </li>
                                ))}
                            </ul>
                        </>
                    )}
                    <p className="text-xs font-semibold uppercase tracking-wide text-content-muted">{t('standard')}</p>
                    {error && !data ? (
                        <p role="alert" className="text-sm text-content-error">{t('failed')}</p>
                    ) : (
                        <ul className="divide-y divide-border-subtle" id="task-library-list">
                            {shown.map((task) => (
                                <li key={task.key}>
                                    <button
                                        type="button"
                                        onClick={() => choose({
                                            title: task.title[locale],
                                            farmTaskType: task.farmTaskType,
                                            description: task.description[locale],
                                        })}
                                        className={cn('w-full py-tight text-left hover:bg-bg-muted/50')}
                                        data-key={task.key}
                                    >
                                        <span className="block font-medium text-content-emphasis">{task.title[locale]}</span>
                                        <span className="block text-sm text-content-muted">{task.description[locale]}</span>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            </Modal.Body>
        </Modal>
    );
}
