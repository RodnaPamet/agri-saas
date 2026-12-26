import { useEffect } from 'react';

import { holdUnsaved } from '@/lib/unsaved/registry';

/**
 * Says that this form holds input that is not saved, for as long as `dirty` is
 * true and the form is on the page. A `<Modal>` already does this for itself;
 * pages, sheets and message boxes call it. It asks the person nothing.
 */
export function useUnsavedChanges(dirty: boolean): void {
    useEffect(() => (dirty ? holdUnsaved() : undefined), [dirty]);
}
