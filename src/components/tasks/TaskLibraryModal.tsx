'use client';

/**
 * The task library (agri-saas #3656; owner, 2026-12-21): the + on «Задачи»
 * opens this first. «Празна задача» sits ABOVE the list (owner: «new task is
 * not beneath the standard task list, but above it»), then the farm's own
 * templates once they ship, then the 50 standard tasks, most used first.
 * Choosing one hands it to the new-task form, filled; nothing is created
 * here.
 */
import { useMemo, useState, type Dispatch, type SetStateAction } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { Modal } from '@/components/ui/modal';
import { Input } from '@/components/ui/input';
import { useTenantSWR } from '@/lib/hooks/use-tenant-swr';
import { cn } from '@/lib/cn';

export interface LibraryTask {
    key: string;
    rank: number;
    farmTaskType: string;
    operationType: 'SPRAY' | 'FERTILIZE' | 'SEED' | null;
    title: { bg: string; en: string };
    description: { bg: string; en: string };
}

interface TaskLibrary {
    standard: LibraryTask[];
    own: unknown[];
}

export interface TaskLibraryModalProps {
    open: boolean;
    setOpen: Dispatch<SetStateAction<boolean>>;
    /** `null` is «Празна задача». */
    onChoose: (task: LibraryTask | null) => void;
}

export function TaskLibraryModal({ open, setOpen, onChoose }: TaskLibraryModalProps) {
    const t = useTranslations('taskLibrary');
    const locale = useLocale() === 'bg' ? 'bg' : 'en';
    const { data, error } = useTenantSWR<TaskLibrary>(open ? '/task-templates' : null);
    const [query, setQuery] = useState('');

    const shown = useMemo(() => {
        const q = query.trim().toLocaleLowerCase(locale);
        const all = data?.standard ?? [];
        if (!q) return all;
        return all.filter((task) => task.title[locale].toLocaleLowerCase(locale).includes(q));
    }, [data, query, locale]);

    const choose = (task: LibraryTask | null) => {
        setOpen(false);
        setQuery('');
        onChoose(task);
    };

    return (
        <Modal showModal={open} setShowModal={setOpen} size="lg" title={t('title')}>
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
                    <p className="text-xs font-semibold uppercase tracking-wide text-content-muted">{t('standard')}</p>
                    {error && !data ? (
                        <p role="alert" className="text-sm text-content-error">{t('failed')}</p>
                    ) : (
                        <ul className="divide-y divide-border-subtle" id="task-library-list">
                            {shown.map((task) => (
                                <li key={task.key}>
                                    <button
                                        type="button"
                                        onClick={() => choose(task)}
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
