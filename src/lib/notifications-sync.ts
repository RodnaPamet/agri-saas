/**
 * «A notification was read», told between the bell and the lists on the page:
 * the bell keeps its own copy, so without this a row read in one stays unread
 * in the other until the next poll, five minutes later on a healthy stream.
 */
const EVENT = 'agrent:notification-read';
type Side = 'bell' | 'list';

export function announceNotificationRead(from: Side): void {
    window.dispatchEvent(new CustomEvent<Side>(EVENT, { detail: from }));
}

/** Calls back for what the OTHER side read. Returns the unsubscribe. */
export function onNotificationRead(self: Side, callback: () => void): () => void {
    const listener = (e: Event) => {
        if ((e as CustomEvent<Side>).detail !== self) callback();
    };
    window.addEventListener(EVENT, listener);
    return () => window.removeEventListener(EVENT, listener);
}
