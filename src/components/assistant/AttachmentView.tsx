'use client';

import { useEffect, useRef } from 'react';
import { useTranslations } from 'next-intl';
import { HintCard } from '@/components/ag/photo-hint-dialog';
import { RefusalNotice } from '@/components/assistant/RefusalNotice';
import { MAX_PHOTO_MB, type AttachedForm, type Attachment, type PaperWarning } from '@/components/assistant/use-attachment';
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
    onParcel,
    onRemove,
}: {
    attachment: Attachment;
    onForm: (form: AttachedForm) => void;
    onLine: (line: DailyValues<'cost'>, index: number) => void;
    onGoods: (goods: DailyValues<'stock_receipt'>, index: number) => void;
    onBlock: (blockId: string, of: 'boundaries' | 'soil') => void;
    onParcel: (parcelId: string) => void;
    onRemove: () => void;
}) {
    const t = useTranslations('assistantPanel.attachment');
    const money = useExactMoneyFormatter();
    const { formatDecimal } = useNumberFormat();
    const { file, forms, step, opened } = attachment;
    const waits = step.kind === 'recognising' || step.kind === 'reading';
    const mayKeep = step.kind === 'known' && step.taken === 'invoice';

    // It is drawn under the conversation, which may be longer than the panel.
    const box = useRef<HTMLElement>(null);
    useEffect(() => {
        box.current?.scrollIntoView?.({ block: 'nearest' });
    }, [attachment.id, step.kind]);

    return (
        <section ref={box} aria-label={t('title')} className="space-y-tight pb-4" data-testid="assistant-attachment">
            <div className="flex items-center justify-between gap-tight">
                <p className="min-w-0 break-words text-sm font-semibold text-content-emphasis">{file.name}</p>
                <IconAction variant="ghost" icon={<Xmark className="size-4" />} label={t('remove')} onClick={onRemove} />
            </div>
            {waits && (
                <p role="status" className="text-sm text-content-muted">
                    {t(step.kind)}
                </p>
            )}
            {step.kind === 'known' && forms.length === 0 && <p className="text-sm">{t('mayNot')}</p>}
            {step.kind === 'known' && forms.length > 0 && step.taken === null && <p className="text-sm">{t('ask')}</p>}
            {mayKeep && (
                <div className="space-y-1">
                    <p className="text-sm">{t('keepInvoice')}</p>
                    <Button variant="primary" size="sm" text={t('keepInvoiceYes')} onClick={() => onForm('invoice')} />
                </div>
            )}
            {step.kind === 'unreadable' && <InlineNotice variant="warning">{t('heic')}</InlineNotice>}
            {step.kind === 'too-large' && <InlineNotice variant="warning">{t('tooLarge', { mb: MAX_PHOTO_MB })}</InlineNotice>}
            {step.kind === 'failed' && <RefusalNotice refused={step.refused} otherwise={t('failed')} />}
            {step.kind === 'hint' && <HintCard hint={step.hint} />}
            {step.kind === 'blocks' && (
                <div className="space-y-1">
                    <p className="text-sm">{step.blocks.length === 0 ? t('blocksMissing') : t(step.of === 'soil' ? 'whichBlockSoil' : 'whichBlock')}</p>
                    <div className="flex flex-wrap gap-tight">
                        {step.blocks.map((block) => (
                            <Button key={block.id} variant="secondary" size="sm" text={block.name} onClick={() => onBlock(block.id, step.of)} />
                        ))}
                    </div>
                </div>
            )}
            {step.kind === 'parcels' && (
                <div className="space-y-1">
                    <p className="text-sm">{t(step.parcels.length === 0 ? 'parcelsMissing' : 'whichParcel')}</p>
                    <div className="flex flex-wrap gap-tight">
                        {step.parcels.map((parcel) => (
                            <Button key={parcel.id} variant="secondary" size="sm" text={parcel.name} onClick={() => onParcel(parcel.id)} />
                        ))}
                    </div>
                </div>
            )}
            {step.kind === 'lines' && (
                <div className="space-y-1">
                    <p className="text-sm">{step.lines.length > 0 ? t('lines') : t('linesMissing')}</p>
                    {step.leftOut && <InlineNotice variant="warning">{t('linesLeftOut')}</InlineNotice>}
                    <Warnings of={step.warnings} />
                    <ul className="space-y-1">
                        {step.lines.map((line, i) => (
                            <li key={i}>
                                <Button
                                    variant="secondary"
                                    size="sm"
                                    text={[line.description ?? line.supplier ?? t('line', { n: i + 1 }), money(line.amount)].join(' · ')}
                                    onClick={() => onLine(line, i)}
                                />
                                {opened.includes(`invoice:${i}`) && <span className="ml-2 text-xs text-content-muted">{t('opened')}</span>}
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
                                    onClick={() => onGoods(goods, i)}
                                />
                                {opened.includes(`delivery:${i}`) && <span className="ml-2 text-xs text-content-muted">{t('opened')}</span>}
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {!waits && forms.length > 0 && <p className="text-xs text-content-subtle">{t('byButton')}</p>}
            {!waits && (
                <div className="flex flex-wrap gap-tight">
                    {forms.filter((form) => !(mayKeep && form === 'invoice')).map((form) => (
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
