'use client';

/**
 * One photograph chosen for a message, before it is sent (#3857): the button,
 * the preview with its remove control, and what is wrong with a file that
 * cannot go. The sending itself is the caller's.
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

    // The preview holds the whole file in memory until it is let go.
    const url = photo?.url;
    React.useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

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
        const file = await downscalePhoto(picked);
        setPreparing(false);
        if (file.size > DM_PHOTO_MAX_BYTES) {
            setProblem(t('photoTooLarge', { mb: DM_PHOTO_MAX_BYTES / (1024 * 1024) }));
            return;
        }
        setPhoto({ file, url: URL.createObjectURL(file) });
        onChosen?.();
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

    const preview = problem ? (
        <p role="alert" className="text-sm text-content-error">{problem}</p>
    ) : photo ? (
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

    return { file: photo?.file ?? null, preparing, clear, button, preview };
}
