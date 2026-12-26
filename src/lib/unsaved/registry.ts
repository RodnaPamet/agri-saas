/**
 * Is there something on the screen that would be lost by leaving it? (#3903)
 *
 * Every form that holds unsaved input takes a hold and gives it back when it is
 * saved, closed or taken off the page. Kept at module level, not in a provider,
 * so that something outside the page can ask. It only knows; it asks nobody.
 */
let holds = 0;
const listeners = new Set<() => void>();

function change(by: 1 | -1) {
    holds += by;
    listeners.forEach((listener) => listener());
}

/** Take a hold. The answer gives it back, and giving it back twice counts once. */
export function holdUnsaved(): () => void {
    let held = true;
    change(1);
    return () => {
        if (!held) return;
        held = false;
        change(-1);
    };
}

export function hasUnsavedChanges(): boolean {
    return holds > 0;
}

/** For `useSyncExternalStore`, with `hasUnsavedChanges` as the snapshot. */
export function subscribeUnsaved(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}
