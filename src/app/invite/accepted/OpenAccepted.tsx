'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { InlineNotice } from '@/components/ui/inline-notice';
import { remintSession } from '@/lib/auth/remint-session';

interface OpenAcceptedProps {
    destination: string;
    labels: { opening: string; failed: string; retry: string };
    /** Injected by tests; a full navigation, so the new cookie is what the Edge reads. */
    navigate?: (to: string) => void;
}

const replaceLocation = (to: string) => window.location.replace(to);

export function OpenAccepted({ destination, labels, navigate = replaceLocation }: OpenAcceptedProps) {
    const [failed, setFailed] = useState(false);
    const started = useRef(false);

    const open = useCallback(async () => {
        setFailed(false);
        if (await remintSession()) navigate(destination);
        else setFailed(true);
    }, [destination, navigate]);

    useEffect(() => {
        if (started.current) return;
        started.current = true;
        void open();
    }, [open]);

    if (!failed) {
        return (
            <p className="text-content-muted" role="status">
                {labels.opening}
            </p>
        );
    }
    return (
        <div className="space-y-default">
            <InlineNotice variant="error" icon={null}>
                {labels.failed}
            </InlineNotice>
            <Button variant="primary" onClick={() => void open()}>
                {labels.retry}
            </Button>
        </div>
    );
}
