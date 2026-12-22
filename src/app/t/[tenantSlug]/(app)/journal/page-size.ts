/**
 * Roadmap-6 P3 — the bounded first-page size. Server-renders this many
 * rows and each "Load more" fetches another page over the cursor path,
 * replacing the old flat take:200 nested-row cold-start payload.
 *
 * In a plain module, NOT in `JournalClient.tsx`: that file is `'use client'`,
 * and a value exported from it reaches the SERVER page as a client-reference
 * proxy rather than the number 50. Both sides import it from here.
 * `tests/guards/server-imports-no-client-values.test.ts` holds that.
 */
export const JOURNAL_PAGE_SIZE = 50;
