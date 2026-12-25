import { answerBlocks, boldParts } from '@/components/assistant/answer-blocks';

function Line({ text }: { text: string }) {
    return (
        <>
            {boldParts(text).map((part, i) =>
                part.bold ? (
                    <strong key={i} className="font-semibold text-content-emphasis">
                        {part.text}
                    </strong>
                ) : (
                    <span key={i}>{part.text}</span>
                ),
            )}
        </>
    );
}

/** The assistant's answer, with its lists and tables drawn as such. */
export function AnswerText({ text }: { text: string }) {
    return (
        <div className="space-y-tight break-words text-sm text-content-default">
            {answerBlocks(text).map((block, i) => {
                switch (block.kind) {
                    case 'heading':
                        return (
                            <p key={i} className="font-semibold text-content-emphasis">
                                <Line text={block.text} />
                            </p>
                        );
                    case 'paragraph':
                        return (
                            <p key={i} className="whitespace-pre-line">
                                <Line text={block.text} />
                            </p>
                        );
                    case 'table':
                        return (
                            <div key={i} className="overflow-x-auto">
                                <table className="w-full text-left text-sm">
                                    <thead>
                                        <tr>
                                            {block.header.map((cell, c) => (
                                                <th key={c} scope="col" className="py-1 pr-3 font-semibold text-content-emphasis">
                                                    <Line text={cell} />
                                                </th>
                                            ))}
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {block.rows.map((row, r) => (
                                            <tr key={r} className="border-t border-border-subtle">
                                                {row.map((cell, c) => (
                                                    <td key={c} className="py-1 pr-3 align-top">
                                                        <Line text={cell} />
                                                    </td>
                                                ))}
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        );
                    default: {
                        const List = block.kind === 'bullets' ? 'ul' : 'ol';
                        return (
                            <List
                                key={i}
                                className={`space-y-1 pl-5 ${block.kind === 'bullets' ? 'list-disc' : 'list-decimal'}`}
                            >
                                {block.items.map((item, n) => (
                                    <li key={n}>
                                        <Line text={item} />
                                    </li>
                                ))}
                            </List>
                        );
                    }
                }
            })}
        </div>
    );
}
