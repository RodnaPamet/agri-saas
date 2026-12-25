'use client';

import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Sparkle3 } from '@/components/ui/icons/nucleo';

import { setAssistantOpen, useAssistantPanel } from './panel-state';

/** Where focus returns when the panel closes. */
export const ASSISTANT_LAUNCHER_ID = 'assistant-launcher';

/** The top bar's button for the assistant. Nothing where there is no panel to open. */
export function AssistantLauncher() {
    const t = useTranslations('assistant');
    const { mounted, open } = useAssistantPanel();
    if (!mounted) return null;

    return (
        <Button
            id={ASSISTANT_LAUNCHER_ID}
            variant="ghost"
            icon={<Sparkle3 />}
            aria-expanded={open}
            className="pointer-coarse:min-w-11"
            onClick={() => setAssistantOpen(!open)}
        >
            {/* A phone's bar has room for the icon only. */}
            <span className="sr-only md:not-sr-only">{t('title')}</span>
        </Button>
    );
}
