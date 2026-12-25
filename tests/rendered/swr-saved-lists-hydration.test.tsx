/**
 * Saved lists must not break hydration.
 *
 * The server renders every list EMPTY: it has no saved copy. The browser has
 * one, in localStorage, and used to put it in the SWR cache while React was
 * still matching the server's HTML. The two disagreed («Всички задачи» 0 from
 * the server, 1 from the phone), so React threw error 418, discarded the
 * server's page and drew it again: on every full load of a list somebody had
 * opened before.
 *
 * The other half matters as much: the saved rows must still appear WITHOUT the
 * network. The fetcher here never resolves, so a row on screen can only be the
 * saved one.
 *
 * Every case uses its own key and its own person. SWR remembers per key, for
 * the life of the module, what it held before its first write; and a cache goes
 * on writing its person's bucket on `pagehide` after its test has ended.
 */
import React, { Suspense } from 'react';
import { act } from '@testing-library/react';
import { hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import useSWR from 'swr';

import { cacheNamespace, SWRPersistenceProvider } from '@/components/providers/SWRPersistenceProvider';
import { SWR_CACHE_VERSION, storageKey } from '@/lib/swr/persistent-cache';

jest.mock('next/navigation', () => ({ usePathname: () => '/t/acme/farm-tasks' }));

const bucketOf = (user: string) => storageKey(cacheNamespace(user, 'acme'));

function saveOnDevice(user: string, key: string, rows: string[]) {
    window.localStorage.setItem(
        bucketOf(user),
        JSON.stringify({ v: SWR_CACHE_VERSION, t: Date.now(), entries: [[key, rows]] }),
    );
}

const requested = jest.fn();

function TaskCount({ swrKey }: { swrKey: string }) {
    const { data } = useSWR<string[]>(swrKey, (url: string) => {
        requested(url);
        return new Promise<string[]>(() => {});
    });
    return (
        <p>
            {(data ?? []).length}
            {(data ?? []).map((row) => (
                <b key={row}>{row}</b>
            ))}
        </p>
    );
}

let root: Root | null = null;
let host: HTMLElement;

/** Server-render with nothing saved, then hydrate with whatever `save` puts there. */
async function load(tree: React.ReactElement, save: () => void) {
    host.innerHTML = renderToString(tree);
    const served = host.innerHTML;
    save();
    const errors: string[] = [];
    await act(async () => {
        root = hydrateRoot(host, tree, {
            onRecoverableError: (e) => errors.push(e instanceof Error ? e.message : String(e)),
        });
    });
    return { served, errors };
}

beforeEach(() => {
    window.localStorage.clear();
    requested.mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
});

afterEach(async () => {
    await act(async () => root?.unmount());
    root = null;
    host.remove();
});

describe('a full page load with a saved list on the device', () => {
    it('hydrates the served HTML, then shows the saved rows with no answer from the network', async () => {
        const key = '/api/t/acme/farm-tasks?case=shell';
        const { served, errors } = await load(
            <SWRPersistenceProvider userId="shell">
                <TaskCount swrKey={key} />
            </SWRPersistenceProvider>,
            () => saveOnDevice('shell', key, ['Spray North block']),
        );

        expect(served).toContain('<p>0</p>');
        expect(errors).toEqual([]);
        expect(host.textContent).toBe('1Spray North block');
        // Restoring is not a substitute for asking the server.
        expect(requested).toHaveBeenCalledWith(key);
    });

    it('does the same for a part of the page React hydrates later', async () => {
        // Next streams a page inside its own Suspense boundary, which hydrates
        // AFTER the shell. By then the saved rows are already in the cache, so
        // restoring them "after mount" is not enough by itself: the late part
        // must still be told what the server saw.
        const key = '/api/t/acme/locations?case=late';
        let arrive!: () => void;
        const arrived = new Promise<void>((r) => (arrive = r));
        let ready = true; // the server had the code; the browser waits for it
        const LatePage = () => {
            if (!ready) throw arrived;
            return <TaskCount swrKey={key} />;
        };
        const { errors } = await load(
            <SWRPersistenceProvider userId="late">
                <Suspense fallback={null}>
                    <LatePage />
                </Suspense>
            </SWRPersistenceProvider>,
            () => {
                ready = false;
                saveOnDevice('late', key, ['Home Farm']);
            },
        );
        expect(requested).not.toHaveBeenCalled(); // control: it has not hydrated yet

        await act(async () => {
            ready = true;
            arrive();
            await arrived;
        });

        expect(errors).toEqual([]);
        expect(host.textContent).toBe('1Home Farm');
    });

    it('keeps the saved list when the page is left before it was read', () => {
        // The cache is empty until hydration ends. Leaving then must not write
        // that emptiness over what the phone has saved.
        const key = '/api/t/acme/farm-tasks?case=leave';
        saveOnDevice('leave', key, ['Sow South block']);

        renderToString(
            <SWRPersistenceProvider userId="leave">
                <TaskCount swrKey={key} />
            </SWRPersistenceProvider>,
        );
        window.dispatchEvent(new Event('pagehide'));

        expect(window.localStorage.getItem(bucketOf('leave'))).toContain('Sow South block');
    });

    it('still saves on the way out, once it has read what was there', async () => {
        const key = '/api/t/acme/farm-tasks?case=save';
        await load(
            <SWRPersistenceProvider userId="save">
                <TaskCount swrKey={key} />
            </SWRPersistenceProvider>,
            () => saveOnDevice('save', key, ['Harvest East block']),
        );
        window.localStorage.removeItem(bucketOf('save'));

        window.dispatchEvent(new Event('pagehide'));

        expect(window.localStorage.getItem(bucketOf('save'))).toContain('Harvest East block');
    });
});
