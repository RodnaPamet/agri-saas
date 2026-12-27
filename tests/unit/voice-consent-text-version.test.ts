/** The words on the website and the version the server asks about ship together (#3903). */
import { VOICE_CONSENT_TEXT_VERSION } from '@/components/ai/voice-consent';
import { VOICE_CONSENT_VERSION } from '@/lib/legal/voice-consent';

import bg from '../../messages/bg/app.json';
import en from '../../messages/en/app.json';

it('is one version', () => expect(VOICE_CONSENT_TEXT_VERSION).toBe(VOICE_CONSENT_VERSION));

it.each([['bg', bg], ['en', en]] as const)('says where the voice goes, what goes with it and what is kept (%s)', (_l, messages) => {
    const said = messages.voiceConsent;
    expect(said.recording).toContain('Google');
    expect(said.recording).toMatch(/Европейския съюз|European Union/);
    expect(said.names).toMatch(/хората|people/);
    expect(said.answers).toContain('Google');
    expect(said.notKept).toMatch(/не пази|keeps neither/);
});
