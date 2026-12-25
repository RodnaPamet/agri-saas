'use client';

import { useTranslations } from 'next-intl';
import { HintCard } from '@/components/ag/photo-hint-dialog';
import type { AttachedForm, Attachment, PaperWarning } from '@/components/assistant/use-attachment';
import { Button } from '@/components/ui/button';
import { IconAction } from '@/components/ui/icon-action';
import { Xmark } from '@/components/ui/icons/nucleo';
import { InlineNotice } from '@/components/ui/inline-notice';
import type { DailyValues } from '@/lib/assistant/daily-forms';
import { useNumberFormat } from '@/lib/i18n/use-number-format';
import { useExactMoneyFormatter } from '@/lib/tenant-context-provider';

/**
 * The attached file and what came of it. The other forms stay under it, so a
 * wrong guess is one press to put right and the file is not chosen again.
 */
export function AttachmentView({
    attachment,
    onForm,
    onLine,
    onGoods,
    onBlock,
    onRemove,
}: {
    attachment: Attachment;
    onForm: (form: AttachedForm) => void;
    onLine: (line: DailyValues<'cost'>) => void;
    onGoods: (goods: DailyValues<'stock_receipt'>) => void;
    onBlock: (blockId: string) => void;
    onRemove: () => void;
}) {
    const t = useTranslations('assistantPanel.attachment');
    const money = useExactMoneyFormatter();
    const { formatDecimal } = useNumberFormat();
    const { file, forms, step } = attachment;
    const waits = step.kind === 'recognising' || step.kind === 'reading';

    return (
        <section aria-label={t('title')} className="space-y-tight pb-4" data-testid="assistant-attachment">
            <div className="flex items-center justify-between gap-tight">
                <p className="min-w-0 break-words text-sm font-semibold text-content-emphasis">{file.name}</p>
                <IconAction variant="ghost" icon={<Xmark className="size-4" />} label={t('remove')} onClick={onRemove} />
            </div>
            {waits && (
                <p role="status" className="text-sm text-content-muted">
                    {t(step.kind)}
                </p>
            )}
            {step.kind === 'known' && step.taken === null && <p className="text-sm">{t('ask')}</p>}
            {step.kind === 'failed' && <InlineNotice variant="error">{step.message || t('failed')}</InlineNotice>}
            {step.kind === 'hint' && <HintCard hint={step.hint} />}
            {step.kind === 'blocks' && (
                <div className="space-y-1">
                    <p className="text-sm">{step.blocks.length > 0 ? t('whichBlock') : t('blocksMissing')}</p>
                    <div className="flex flex-wrap gap-tight">
                        {step.blocks.map((block) => (
                            <Button key={block.id} variant="secondary" size="sm" text={block.name} onClick={() => onBlock(block.id)} />
                        ))}
                    </div>
                </div>
            )}
            {step.kind === 'lines' && (
                <div className="space-y-1">
                    <p className="text-sm">{step.lines.length > 0 ? t('lines') : t('linesMissing')}</p>
                    <Warnings of={step.warnings} />
                    <ul className="space-y-1">
                        {step.lines.map((line, i) => (
                            <li key={i}>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    text={[line.description ?? line.supplier ?? t('line', { n: i + 1 }), money(line.amount)].join(' · ')}
                                    onClick={() => onLine(line)}
                                />
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {step.kind === 'goods' && (
                <div className="space-y-1">
                    <p className="text-sm">{t('goods')}</p>
                    <Warnings of={step.warnings} />
                    <ul className="space-y-1">
                        {step.goods.map((goods, i) => (
                            <li key={i}>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    text={[goods.productName, `${formatDecimal(goods.quantity)} ${goods.unitLabel ? t(`units.${goods.unitLabel}`) : ''}`]
                                        .filter(Boolean)
                                        .join(' · ')}
                                    onClick={() => onGoods(goods)}
                                />
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {!waits && (
                <div className="flex flex-wrap gap-tight">
                    {forms.map((form) => (
                        <Button key={form} variant="ghost" size="sm" text={t(`forms.${form}`)} onClick={() => onForm(form)} />
                    ))}
                </div>
            )}
            <p className="text-xs text-content-subtle">{t('notStored')}</p>
        </section>
    );
}

/** What the server says of the paper as a whole. One this page does not know still asks for a check. */
function Warnings({ of }: { of: readonly PaperWarning[] }) {
    const t = useTranslations('assistantPanel.attachment');
    return of.map((warning) => (
        <InlineNotice key={warning.code} variant="warning">
            {t.has(`warnings.${warning.code}`) ? t(`warnings.${warning.code}`, warning.params ?? {}) : t('warnings.other')}
        </InlineNotice>
    ));
}
