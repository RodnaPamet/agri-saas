/**
 * A page inside the phone app has no second menu (agrent-ios#910).
 *
 * The app sets `data-embedded` on <html> and trusts the web to do the rest, so
 * nothing here would look broken on the web if a part of the menu lost its
 * mark: the phone would show two menus. An installed app keeps the attribute's
 * name for as long as it is installed, so the name is not ours to change.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { blankNonCode } from '../helpers/blank-non-code';

/** Without its comments: a mark that is only written about marks nothing. */
const read = (file: string) =>
    blankNonCode(readFileSync(path.resolve(__dirname, '../..', file), 'utf8'), { strings: false });

it('the stylesheet hides what is marked, and only inside the app', () => {
    expect(read('src/app/globals.css')).toMatch(/html\[data-embedded\] \[data-shell-menu\] \{\s*display: none !important;/);
});

it.each([
    ['the side menu', 'src/components/layout/AppShell.tsx', /<aside[\s\S]*?data-shell-menu[\s\S]*?>/],
    ['the top bar', 'src/components/layout/AppShell.tsx', /data-shell-menu>\s*<TopChrome/],
    ['the room for the bottom bar', 'src/components/layout/AppShell.tsx', /data-testid="bottom-tab-spacer"\s*data-shell-menu/],
    ['the bottom bar', 'src/components/layout/BottomTabBar.tsx', /<nav[\s\S]*?data-shell-menu[\s\S]*?>/],
])('%s is marked', (_what, file, mark) => {
    expect(read(file)).toMatch(mark);
});
