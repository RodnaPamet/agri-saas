'use client';

import * as React from 'react';

/**
 * Plays a recording that is already on this page.
 *
 * Not `src={route}`: a player asks for a file in pieces, and every request for
 * saved evidence is one recorded opening. In its own file because a `blob:`
 * address is right for a recording and refused for a picture
 * (`photo-previews-pass-the-csp`).
 */
export function EvidenceVoiceNote({ recording, label }: { recording: Blob; label: string }) {
    const player = React.useRef<HTMLAudioElement>(null);
    React.useEffect(() => {
        const url = URL.createObjectURL(recording);
        if (player.current) player.current.src = url;
        return () => URL.revokeObjectURL(url);
    }, [recording]);
    return <audio ref={player} controls aria-label={label} className="block w-full max-w-sm" />;
}
