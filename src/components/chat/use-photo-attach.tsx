'use client';

/**
 * One photograph chosen for a message, before it is sent (#3857): the button,
 * the preview with its remove control, and what is wrong with it. The sending
 * itself is the caller's, who reports a refused photo with `fail`: that text
 * lives here so that it goes when the photo it is about goes.
 *
 * The photo is shrunk HERE, when it is chosen, by the helper the journal
 * already uses, and only then measured: a farmer's 8 MB camera photo is an
 * ordinary photo, not a refusal.
 */
import { useTranslations } from 'next-intl';
import Image from 'next/image';
import * as React from 'react';

import { IconAction } from '@/components/ui/icon-action';
import { NucleoPhoto, Xmark } from '@/components/ui/icons/nucleo';
import { DM_PHOTO_MAX_BYTES, DM_PHOTO_TYPES } from '@/lib/image/dm-photo-limits';
import { downscalePhoto } from '@/lib/image/downscale-photo';

/**
 * The file as a `data:` address. Not `URL.createObjectURL`: the app's content
 * security policy allows no `blob:` picture, so the preview would be broken.
 */
function readAsDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });
}

export function usePhotoAttach({
    sending,
    onChosen,
}: {
    /** While true the photo can be neither changed nor removed. */
    sending: boolean;
    /** A photo that can be sent was chosen. */
    onChosen?: () => void;
}) {
    const t = useTranslations('chat');
    const inputRef = React.useRef<HTMLInputElement>(null);
    const [photo, setPhoto] = React.useState<{ file: File; url: string } | null>(null);
    const [problem, setProblem] = React.useState<string | null>(null);
    const [preparing, setPreparing] = React.useState(false);

    const clear = React.useCallback(() => {
        setPhoto(null);
        setProblem(null);
    }, []);

    const choose = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const picked = event.target.files?.[0];
        // Emptied, or choosing the same file again would change nothing.
        event.target.value = '';
        if (!picked) return;
        clear();
        if (!DM_PHOTO_TYPES.includes(picked.type)) {
            setProblem(t('photoWrongType'));
            return;
        }
        setPreparing(true);
        try {
            const file = await downscalePhoto(picked);
            if (file.size > DM_PHOTO_MAX_BYTES) {
                setProblem(t('photoTooLarge', { mb: DM_PHOTO_MAX_BYTES / (1024 * 1024) }));
                return;
            }
            setPhoto({ file, url: await readAsDataUrl(file) });
            onChosen?.();
        } catch {
            setProblem(t('photoLoadFailed'));
        } finally {
            setPreparing(false);
        }
    };

    const button = (
        <>
            <input
                ref={inputRef}
                type="file"
                className="hidden"
                accept={DM_PHOTO_TYPES.join(',')}
                onChange={(event) => void choose(event)}
                aria-hidden="true"
                tabIndex={-1}
            />
            <IconAction
                icon={<NucleoPhoto />}
                label={t('addPhoto')}
                variant="ghost"
                disabled={sending || preparing}
                onClick={() => inputRef.current?.click()}
            />
        </>
    );

    const refusal = problem ? (
        <p role="alert" className="text-sm text-content-error">{problem}</p>
    ) : null;
    const chosen = photo ? (
        <div className="flex items-center gap-tight">
            <Image
                src={photo.url}
                alt={t('photoAttachment')}
                width={80}
                height={80}
                unoptimized
                className="size-20 rounded-md object-cover"
            />
            {sending ? (
                <p role="status" className="text-xs text-content-muted">{t('photoSending')}</p>
            ) : (
                <IconAction
                    icon={<Xmark />}
                    label={t('removePhoto')}
                    variant="ghost"
                    onClick={clear}
                />
            )}
        </div>
    ) : null;

    return {
        file: photo?.file ?? null,
        preparing,
        clear,
        /** Say why the photo was not sent, or null before trying again. */
        fail: setProblem,
        button,
        preview: <>{refusal}{chosen}</>,
    };
}
