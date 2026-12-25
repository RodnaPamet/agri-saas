import { escapeHtml } from '@/lib/security/escape-html';

/** What was said is plain text and the editor holds HTML: a blank line starts
 *  a paragraph, and nothing said can become markup. */
export function saidAsHtml(text: string): string {
    if (text.trim() === '') return '';
    return text
        .trim()
        .split(/\n\s*\n/)
        .map((part) => `<p>${escapeHtml(part.trim()).replace(/\n/g, '<br>')}</p>`)
        .join('');
}
