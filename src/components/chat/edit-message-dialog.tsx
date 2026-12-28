'use client';

/**
 * Correct the words of one's own message (#3859). The text stays in the field
 * when saving fails, and closing with changes in it asks first.
 */
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Modal } from '@/components/ui/modal';
import { Textarea } from '@/components/ui/textarea';
import { ApiClientError } from '@/lib/api-client';

/** The API's own limit. */
const MAX_LENGTH = 4000;

export interface EditMessageDialogProps {
    readonly initialBody: string;
    /** Rejects when the message was not saved. */
    readonly onSave: (body: string) => Promise<void>;
    readonly onClose: () => void;
}

export function EditMessageDialog({ initialBody, onSave, onClose }: EditMessageDialogProps) {
    const t = useTranslations('chat');
    const [body, setBody] = React.useState(initialBody);
    const [saving, setSaving] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const text = body.trim();
    const changed = text !== initialBody.trim();

    const save = async () => {
        setSaving(true);
        setError(null);
        try {
            await onSave(text);
            onClose();
        } catch (err) {
            // A coded refusal arrives in the reader's language; a rate limit,
            // a server fault and no signal do not.
            const worded = err instanceof ApiClientError && err.status < 500 && err.status !== 429;
            setError((worded && err.message) || t('editFailed'));
            setSaving(false);
        }
    };

    return (
        <Modal
            showModal
            setShowModal={(next) => {
                if (!(typeof next === 'function' ? next(true) : next)) onClose();
            }}
            isDirty={changed}
            // Until the answer is known, closing would hide a failure.
            preventDefaultClose={saving}
        >
            <Modal.Header title={t('editTitle')} />
            <Modal.Body>
                <FormField label={t('editLabel')} error={error ?? undefined}>
                    <Textarea
                        id="edit-message-body"
                        rows={4}
                        value={body}
                        maxLength={MAX_LENGTH}
                        onChange={(e) => setBody(e.target.value)}
                    />
                </FormField>
            </Modal.Body>
            <Modal.Footer>
                <Modal.Actions>
                    <Button variant="secondary" disabled={saving} onClick={onClose}>
                        {t('editCancel')}
                    </Button>
                    <Button
                        variant="primary"
                        disabled={saving || !text || !changed}
                        onClick={() => void save()}
                    >
                        {t('editSave')}
                    </Button>
                </Modal.Actions>
            </Modal.Footer>
        </Modal>
    );
}
