'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { Button } from '@/components/ui/button';
import { FileUpload } from '@/components/ui/file-upload';
import { FormField } from '@/components/ui/form-field';
import { InlineNotice } from '@/components/ui/inline-notice';
import { Input } from '@/components/ui/input';
import { Modal } from '@/components/ui/modal';
import { parseApiError } from '@/lib/api-client';
import { useDateFormat } from '@/lib/i18n/use-date-format';
import { useWriteKey } from '@/lib/hooks/use-write-key';
import { lostOn, nameOf, type DocumentSettings } from './document-row';

/**
 * The server stops reading a request past ten megabytes. Said here, before a
 * slow connection has sent them all.
 */
const MAX_MB = 10;

/** «Нов документ»: the file, its name, and what will become of it. */
export function UploadDocumentModal({
    farmSlug,
    file: attached,
    settings,
    keptAtLeastMonths,
    onClose,
    onUploaded,
}: {
    farmSlug: string;
    /** From the assistant's paperclip; null when the person chooses here. */
    file: File | null;
    settings: DocumentSettings;
    /** Kept this long whatever the farm's own term, for a file that goes to a lot. */
    keptAtLeastMonths?: number;
    onClose: () => void;
    onUploaded: (documentId: string) => void;
}) {
    const t = useTranslations('documents');
    const { formatDate } = useDateFormat();
    const writeKey = useWriteKey();
    const [file, setFile] = useState<File | null>(attached);
    const [name, setName] = useState(attached ? nameOf(attached.name) : '');
    const [sending, setSending] = useState(false);
    const [failure, setFailure] = useState<string | null>(null);
    const lost = lostOn(settings, new Date(), keptAtLeastMonths);
    const tooLarge = file !== null && file.size > MAX_MB * 1024 * 1024;

    const upload = async () => {
        if (file === null || tooLarge) return;
        const url = `/api/t/${farmSlug}/documents`;
        const body = new FormData();
        body.append('file', file);
        body.append('name', name.trim() || nameOf(file.name));
        setSending(true);
        setFailure(null);
        try {
            const res = await fetch(url, {
                method: 'POST',
                body,
                // The same file sent again after a lost answer is one document.
                headers: { 'Idempotency-Key': writeKey.keyFor(url, [file.name, file.size, file.lastModified]) },
            });
            if (!res.ok) {
                setFailure((await parseApiError(res)).message ?? t('uploadFailed'));
                return;
            }
            const { id } = (await res.json()) as { id: string };
            writeKey.done();
            onUploaded(id);
        } catch {
            setFailure(t('uploadFailed'));
        } finally {
            setSending(false);
        }
    };

    return (
        <Modal
            showModal
            setShowModal={(next) => {
                if (!(typeof next === 'function' ? next(true) : next)) onClose();
            }}
            title={t('uploadTitle')}
            preventDefaultClose={sending}
        >
            <Modal.Header title={t('uploadTitle')} />
            <Modal.Form
                id="document-upload-form"
                onSubmit={(event) => {
                    event.preventDefault();
                    void upload();
                }}
            >
                <Modal.Body>
                    <div className="space-y-default">
                        {failure && <InlineNotice variant="error">{failure}</InlineNotice>}
                        {file === null ? (
                            <FileUpload
                                accept="any"
                                variant="plain"
                                className="h-32 rounded-lg border border-border-subtle"
                                content={t('chooseFile')}
                                accessibilityLabel={t('chooseFile')}
                                maxFileSizeMB={MAX_MB}
                                onChange={({ file: chosen }: { file: File }) => {
                                    setFile(chosen);
                                    setName(nameOf(chosen.name));
                                }}
                            />
                        ) : (
                            <p className="break-words text-sm text-content-muted">{file.name}</p>
                        )}
                        {tooLarge && <InlineNotice variant="error">{t('tooLarge', { mb: MAX_MB })}</InlineNotice>}
                        <FormField label={t('name')}>
                            <Input id="document-name" value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
                        </FormField>
                        {lost && <InlineNotice variant="warning">{t('willBeLost', { day: formatDate(lost) })}</InlineNotice>}
                    </div>
                </Modal.Body>
                <Modal.Actions>
                    <Button variant="secondary" size="sm" type="button" onClick={onClose} disabled={sending}>
                        {t('cancel')}
                    </Button>
                    <Button
                        variant="primary"
                        size="sm"
                        type="submit"
                        id="document-upload-submit"
                        loading={sending}
                        disabled={file === null || tooLarge}
                    >
                        {t('upload')}
                    </Button>
                </Modal.Actions>
            </Modal.Form>
        </Modal>
    );
}
