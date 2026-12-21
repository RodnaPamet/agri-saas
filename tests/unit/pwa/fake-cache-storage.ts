/**
 * An in-memory CacheStorage for the P11.5 share-target tests. Node 22 ships
 * `Request`/`Response`/`File`, so the stored entries are real ones — what the
 * worker writes is read back with the same headers and bytes the page reads.
 */
export class FakeCache {
    readonly entries = new Map<string, Response>();
    private keyOf(req: RequestInfo | URL): string {
        const raw = typeof req === 'string' ? req : req instanceof URL ? req.href : req.url;
        return new URL(raw, 'https://app.agrent.bg').href;
    }
    async put(req: RequestInfo | URL, res: Response): Promise<void> {
        this.entries.set(this.keyOf(req), res);
    }
    async match(req: RequestInfo | URL): Promise<Response | undefined> {
        return this.entries.get(this.keyOf(req))?.clone();
    }
    async delete(req: RequestInfo | URL): Promise<boolean> {
        return this.entries.delete(this.keyOf(req));
    }
    async keys(): Promise<Request[]> {
        return [...this.entries.keys()].map((k) => new Request(k));
    }
}

export class FakeCacheStorage {
    readonly buckets = new Map<string, FakeCache>();
    async open(name: string): Promise<FakeCache> {
        let c = this.buckets.get(name);
        if (!c) {
            c = new FakeCache();
            this.buckets.set(name, c);
        }
        return c;
    }
    async keys(): Promise<string[]> {
        return [...this.buckets.keys()];
    }
    async delete(name: string): Promise<boolean> {
        return this.buckets.delete(name);
    }
    async has(name: string): Promise<boolean> {
        return this.buckets.has(name);
    }
}
