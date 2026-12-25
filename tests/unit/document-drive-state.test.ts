/**
 * Whether a farm's documents can be copied to Google Drive, as the page and
 * the phone show it (#3898). A «connected» that copies nothing would hide the
 * warning that a document will be lost.
 */
const listGoogleConnections = jest.fn();
jest.mock('@/app-layer/integrations/providers/google/service', () => ({
    listGoogleConnections: (...args: unknown[]) => listGoogleConnections(...args),
}));

import { googleDriveState } from '@/app-layer/usecases/document-drive-state';
import { makeRequestContext } from '../helpers/make-context';

const state = () => googleDriveState(makeRequestContext('OWNER'));
const connection = (isEnabled: boolean, configJson: unknown) => ({ id: 'c1', isEnabled, configJson });

it.each([
    ['an enabled connection that includes Drive', [connection(true, { grantedProducts: { drive: true } })], true],
    ['a calendar alone', [connection(true, { grantedProducts: { calendar: true } })], false],
    ['one switched off', [connection(false, { grantedProducts: { drive: true } })], false],
    ['one with nothing written about it', [connection(true, null)], false],
    ['no connection', [], false],
])('%s', async (_name, connections, connected) => {
    listGoogleConnections.mockResolvedValue(connections);
    expect(await state()).toEqual({ connected });
});

it('says not connected, and takes no page down, when it cannot be read', async () => {
    listGoogleConnections.mockRejectedValue(new Error('unavailable'));
    expect(await state()).toEqual({ connected: false });
});
