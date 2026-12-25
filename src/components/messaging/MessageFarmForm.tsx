'use client';

/**
 * Which of your farms the message is from, then «Пиши» (#3861).
 *
 * Asked only of somebody with more than one, because the farm is recorded on
 * the conversation the first time and never changed afterwards.
 */
import { useTranslations } from 'next-intl';
import { useState } from 'react';

import { FormField } from '@/components/ui/form-field';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';

import { MessageFarmButton } from './MessageFarmButton';

export function MessageFarmForm({
    handle,
    farms,
}: {
    handle: string;
    /** The farms this person can write from; at least one. */
    farms: readonly { slug: string; name: string }[];
}) {
    const t = useTranslations('messageFarm');
    const [slug, setSlug] = useState(farms[0].slug);

    return (
        <div className="space-y-default">
            {farms.length > 1 ? (
                <FormField label={t('fromFarm')}>
                    <RadioGroup value={slug} onValueChange={setSlug} className="gap-0">
                        {farms.map((farm) => (
                            <label
                                key={farm.slug}
                                htmlFor={`message-from-${farm.slug}`}
                                className="flex min-h-11 cursor-pointer items-center gap-compact text-sm text-content-default"
                            >
                                <RadioGroupItem id={`message-from-${farm.slug}`} value={farm.slug} />
                                {farm.name}
                            </label>
                        ))}
                    </RadioGroup>
                </FormField>
            ) : null}
            <MessageFarmButton handle={handle} tenantSlug={slug} />
        </div>
    );
}
