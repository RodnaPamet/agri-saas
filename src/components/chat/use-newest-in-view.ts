'use client';

import * as React from 'react';

/**
 * Opens a feed at its newest post, and says whether that post is on the screen
 * (#3857).
 *
 * The feed reads downward, so without this it opens at the OLDEST post of the
 * page, with the new ones many screens below. A reader at the end stays there
 * when posts arrive, a photo loads, or the page below takes more room; one who
 * has scrolled up to read is never moved.
 *
 * `end` is the timeline's marker under the newest post.
 */
export function useNewestInView(end: HTMLElement | null): boolean {
    const [seen, setSeen] = React.useState<HTMLElement | null>(null);
    const follow = React.useRef(true);

    React.useLayoutEffect(() => {
        if (!end) {
            follow.current = true;
            return;
        }
        // `scrollIntoView` because the scroller is the page on a phone and the
        // timeline on a desktop; centred, to clear the phone's bottom bar.
        const stay = () => {
            if (follow.current) end.scrollIntoView({ block: 'center' });
        };
        stay();
        // Told before `inView` below in the same frame, so it moves in time.
        const resize = new ResizeObserver(stay);
        const timeline = end.closest('[data-timeline-mode]');
        if (timeline) [timeline, ...timeline.children].forEach((el) => resize.observe(el));

        const inView = new IntersectionObserver((entries) => {
            const there = entries.at(-1)?.isIntersecting === true;
            follow.current = there;
            setSeen(there ? end : null);
            // The bottom bar covers this much of a phone's screen.
        }, { rootMargin: '0px 0px -56px 0px' });
        inView.observe(end);
        return () => {
            resize.disconnect();
            inView.disconnect();
        };
    }, [end]);

    return end !== null && seen === end;
}
