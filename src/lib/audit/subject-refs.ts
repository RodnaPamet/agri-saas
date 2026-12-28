/**
 * How an audit entry names a record whose own name may be a person's (#3812).
 *
 * A contract's counterparty can be somebody trading in their own name, and a
 * file is called whatever the person who uploaded it called it. An audit row is
 * hash-chained and outlives an erasure, so the name does not go in: the writer
 * puts one of these references in `details`, and `resolveAuditSubjects` puts
 * the record's current name back when the log is READ.
 *
 * One module for both halves, so the spelling a writer stores is the spelling
 * the reader looks for.
 */
export type AuditSubject = 'contract' | 'file' | 'evidence';

export const contractRef = (id: string): string => `contract ${id}`;
export const fileRef = (id: string): string => `file ${id}`;
export const evidenceRef = (id: string): string => `evidence ${id}`;

/** A generated id only, so an ordinary word after «file» is never looked up. */
const SUBJECT_REF = /\b(contract|file|evidence) (c[a-z0-9]{20,})\b/g;

/** Every record `details` refers to. */
export function subjectsIn(details: string): Array<{ subject: AuditSubject; id: string }> {
    return [...details.matchAll(SUBJECT_REF)].map((m) => ({ subject: m[1] as AuditSubject, id: m[2] }));
}

/**
 * `details` with each reference replaced by `nameOf`'s answer; one it does not
 * know stays as it is. Some entries store `details` as JSON text, so a name
 * put into one of those is escaped the way JSON needs.
 */
export function nameSubjects(
    details: string,
    nameOf: (subject: AuditSubject, id: string) => string | undefined,
): string {
    const isJson = details.startsWith('{');
    return details.replace(SUBJECT_REF, (whole, subject: AuditSubject, id: string) => {
        const name = nameOf(subject, id);
        if (!name) return whole;
        const text = subject === 'contract' ? `contract with ${name}` : name;
        return isJson ? JSON.stringify(text).slice(1, -1) : text;
    });
}
