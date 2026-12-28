'use client';

/**
 * Choose a reaction to one message (#3859). Choosing one already given takes
 * it back. The six are the ones the iPhone offers; one given elsewhere that is
 * not among them is listed too, or it could never be removed here.
 */
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Modal } from '@/components/ui/modal';

const CHOICES = [
    ['👍', 'reactionLike'],
    ['❤️', 'reactionHeart'],
    ['😄', 'reactionLaugh'],
    ['😮', 'reactionSurprise'],
    ['😢', 'reactionSad'],
    ['🙏', 'reactionThanks'],
] as const;

export interface ReactionPickerProps {
    /** The emoji the reader has already put on this message. */
    readonly mine: readonly string[];
    readonly onChoose: (emoji: string) => void;
    readonly onClose: () => void;
}

export function ReactionPicker({ mine, onChoose, onClose }: ReactionPickerProps) {
    const t = useTranslations('chat');
    const known = new Set<string>(CHOICES.map(([emoji]) => emoji));
    const options = [
        ...CHOICES.map(([emoji, key]) => ({ emoji: emoji as string, label: t(key) })),
        ...mine.filter((emoji) => !known.has(emoji)).map((emoji) => ({ emoji, label: emoji })),
    ];
    return (
        <Modal
            showModal
            setShowModal={(next) => {
                if (!(typeof next === 'function' ? next(true) : next)) onClose();
            }}
            size="sm"
        >
            <Modal.Header title={t('addReaction')} description={t('reactionHint')} />
            <Modal.Body>
                <div className="flex flex-wrap gap-tight">
                    {options.map(({ emoji, label }) => (
                        <Button
                            key={emoji}
                            variant={mine.includes(emoji) ? 'secondary' : 'ghost'}
                            aria-label={label}
                            aria-pressed={mine.includes(emoji)}
                            onClick={() => {
                                onChoose(emoji);
                                onClose();
                            }}
                            className="min-w-11 text-lg"
                        >
                            {emoji}
                        </Button>
                    ))}
                </div>
            </Modal.Body>
        </Modal>
    );
}
