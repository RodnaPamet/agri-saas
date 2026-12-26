/**
 * «Add to Home Screen» is not offered on a page the phone app shows itself
 * (agrent-ios#910): the person is in the installed app already, and the hint
 * would lie over the form they opened.
 */
import { render, screen } from '@testing-library/react';

import { InstallPrompt } from '@/components/pwa/InstallPrompt';
import { readCatalogue } from '../helpers/catalogue';
import { restoreViewport, setViewport } from './viewport';

const EN = readCatalogue('en');
const IPHONE =
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const own = navigator.userAgent;

beforeEach(() => {
    setViewport('mobile');
    window.localStorage.clear();
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: IPHONE });
});
afterEach(() => {
    delete document.documentElement.dataset.embedded;
    Object.defineProperty(navigator, 'userAgent', { configurable: true, value: own });
    restoreViewport();
});

it('is offered in Safari on an iPhone', () => {
    render(<InstallPrompt />);
    expect(screen.getByTestId('ios-install-hint')).toHaveTextContent(EN.installPrompt.a2hsTitle);
});

it('is not offered inside the app', () => {
    document.documentElement.setAttribute('data-embedded', '');
    render(<InstallPrompt />);
    expect(screen.queryByTestId('ios-install-hint')).toBeNull();
});
