/**
 * The assistant writes Markdown. This reads the few shapes it uses:
 * paragraphs, headings, lists and tables. Anything else stays a paragraph, so
 * a shape this does not know costs its look and never its words. The phone
 * reads the same shapes (`AssistantAnswer.swift`).
 */
export type AnswerBlock =
    | { readonly kind: 'paragraph' | 'heading'; readonly text: string }
    | { readonly kind: 'bullets' | 'numbered'; readonly items: readonly string[] }
    | { readonly kind: 'table'; readonly header: readonly string[]; readonly rows: readonly (readonly string[])[] };

const HEADING = /^#{1,6}\s+(.*)$/;
const BULLET = /^[-*•]\s+(.*)$/;
const NUMBERED = /^\d+[.)]\s+(.*)$/;
const RULE = /^([-*_])\1{2,}$/;
const TABLE_RULE = /^\|?[\s:|-]+\|?$/;

const cellsOf = (line: string) =>
    line
        .replace(/^\||\|$/g, '')
        .split('|')
        .map((cell) => cell.trim());

export function answerBlocks(text: string): AnswerBlock[] {
    const blocks: AnswerBlock[] = [];
    const lines = text.split(/\r?\n/).map((line) => line.trim());
    let paragraph: string[] = [];
    const flush = () => {
        if (paragraph.length > 0) blocks.push({ kind: 'paragraph', text: paragraph.join('\n') });
        paragraph = [];
    };
    for (let i = 0; i < lines.length; ) {
        const line = lines[i];
        const run = (matches: (line: string) => boolean) => {
            flush();
            const from = i;
            while (i < lines.length && matches(lines[i])) i += 1;
            return lines.slice(from, i);
        };
        if (line === '' || RULE.test(line)) {
            flush();
            i += 1;
        } else if (line.startsWith('|')) {
            const [header, ...rows] = run((l) => l.startsWith('|'))
                .filter((l) => !TABLE_RULE.test(l))
                .map(cellsOf);
            if (header) blocks.push({ kind: 'table', header, rows });
        } else if (HEADING.test(line)) {
            flush();
            blocks.push({ kind: 'heading', text: line.replace(HEADING, '$1') });
            i += 1;
        } else if (BULLET.test(line)) {
            blocks.push({ kind: 'bullets', items: run((l) => BULLET.test(l)).map((l) => l.replace(BULLET, '$1')) });
        } else if (NUMBERED.test(line)) {
            blocks.push({ kind: 'numbered', items: run((l) => NUMBERED.test(l)).map((l) => l.replace(NUMBERED, '$1')) });
        } else {
            paragraph.push(line);
            i += 1;
        }
    }
    flush();
    return blocks;
}

/** The bold parts of a line, in order. */
export function boldParts(text: string): { readonly text: string; readonly bold: boolean }[] {
    return text
        .split(/\*\*(.+?)\*\*/g)
        .map((part, i) => ({ text: part, bold: i % 2 === 1 }))
        .filter((part) => part.text !== '');
}
