/**
 * The report categories offered on a public farm page — `/f/{handle}`.
 *
 * In its own plain module, NOT in `PublicProfileReport.tsx`, and that is
 * load-bearing. That file is `'use client'`, so a VALUE it exports reaches a
 * server component as a client-reference proxy rather than an array: the page
 * called `.map` on the proxy and answered 500 for every farm. The server page
 * builds the labels from this list and the client form renders the radios
 * from it, so both import it from here.
 *
 * `MISLEADING_LISTING` is a listing's case and is left out; every value is in
 * `REPORT_REASON_CODES`.
 */
export const PROFILE_REPORT_REASONS = [
    'ILLEGAL_CONTENT',
    'SCAM_OR_FRAUD',
    'SPAM',
    'HARASSMENT_OR_HATE',
    'INTELLECTUAL_PROPERTY',
    'PERSONAL_DATA',
    'OTHER',
] as const;

export type ProfileReportReason = (typeof PROFILE_REPORT_REASONS)[number];
