/**
 * Whether what a screen watches is on the screen. jsdom lays nothing out, so
 * the shared stub never answers and anything waiting to be SEEN never is.
 *
 * `installInView()` before rendering; `setInView(false)` for somebody who has
 * scrolled away or put the tab behind another.
 */
import { act } from '@testing-library/react';

type Watcher = { tell: () => void };

const watchers = new Set<Watcher>();
let inView = true;
let hidden = false;

export function installInView(): void {
    inView = true;
    hidden = false;
    class Observer {
        private readonly watcher: Watcher;
        constructor(callback: IntersectionObserverCallback) {
            this.watcher = {
                tell: () => callback(
                    [{ isIntersecting: inView } as IntersectionObserverEntry],
                    this as unknown as IntersectionObserver,
                ),
            };
        }
        observe() { watchers.add(this.watcher); this.watcher.tell(); }
        disconnect() { watchers.delete(this.watcher); }
        unobserve() {}
        takeRecords() { return []; }
    }
    window.IntersectionObserver = Observer as unknown as typeof IntersectionObserver;
    Element.prototype.scrollIntoView = () => undefined;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
}

export function setInView(next: boolean): void {
    inView = next;
    act(() => { [...watchers].forEach((w) => w.tell()); });
}

export function setTabHidden(next: boolean): void {
    hidden = next;
    act(() => { document.dispatchEvent(new Event('visibilitychange')); });
}
