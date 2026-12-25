'use client';

/**
 * The assistant's place in the app shell (#3903). The layout renders it only
 * where the assistant is switched on, and that is what shows the button that
 * opens it. The panel's own code loads at the first opening, not before.
 */
import dynamic from 'next/dynamic';
import { useEffect, useState } from 'react';

import { useAssistantMounted, useAssistantPanel } from './panel-state';
import type { AssistantOwner } from './store';
import { watchTypedFields } from './typed-fields';

const AssistantPanel = dynamic(() => import('./AssistantPanel').then((m) => m.AssistantPanel), {
    ssr: false,
});

export function AssistantMount({ userId, tenantSlug }: AssistantOwner) {
    useAssistantMounted();
    useEffect(watchTypedFields, []);
    const { open } = useAssistantPanel();
    // Open already when this came on the page: the person is back from
    // `/account`, or changed the farm, and did not just press the button.
    const [cameBackOpen, setCameBackOpen] = useState(open);
    if (!open && cameBackOpen) setCameBackOpen(false);
    // Stays once opened: a closing sheet still gives the focus back, and still
    // says which page it opened.
    const [opened, setOpened] = useState(open);
    if (open && !opened) setOpened(true);

    return opened ? (
        <AssistantPanel userId={userId} tenantSlug={tenantSlug} cameBackOpen={cameBackOpen} />
    ) : null;
}
