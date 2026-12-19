import { useCallback } from 'react';

import { DOWNLOAD_FANFARE, claimDownloadFanfare } from '@/lib/celebrations';
import { useCelebration } from './use-celebration';

/**
 * Call after a PDF or a zip has downloaded (owner, 2026-12-19): the first
 * time on a given day it plays the fanfare inflect plays when all evidence is
 * current; after that it does nothing until tomorrow. Never on a failure —
 * call it only once the file is the browser's.
 */
export function useDownloadFanfare(): () => void {
    const { celebrate } = useCelebration();
    return useCallback(() => {
        if (claimDownloadFanfare()) celebrate(DOWNLOAD_FANFARE);
    }, [celebrate]);
}
