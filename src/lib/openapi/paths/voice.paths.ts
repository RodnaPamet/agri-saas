/**
 * Dictation (#3901, #3902): the recording, the person's agreement, the farm's
 * switch. Documented the day it lands because agrent-ios records against it.
 */
import { AI_VOICE_NAMES } from '@/lib/speech/voices';
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';

import { SpeakAnswerSchema, UpdateVoiceSettingsSchema } from '@/app-layer/schemas/tenant-config.schemas';
import { codedErrorResponses, op } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

export const VoiceConsentStateSchema = z
    .object({
        consentedAt: z.string().datetime({ offset: true }).nullable(),
        version: z.string().nullable().openapi({ description: 'The version the person agreed to, or `null`.' }),
        currentVersion: z.string().openapi({
            description: 'The version required now. Send it back as `version` when recording the agreement.',
        }),
        provider: z.string().openapi({ description: 'The company the voice is sent to (`Google`).' }),
        required: z.boolean().openapi({
            description: 'True when the person must be asked before the first recording. While true, dictation answers 403 `VOICE_CONSENT_REQUIRED`.',
        }),
    })
    .openapi('VoiceConsentState');

const VoiceSettingsSchema = z
    .object({
        enabled: z.boolean().openapi({ description: 'Dictation. On unless turned off.' }),
        aiVoice: z.boolean().openapi({ description: 'The assistant\'s answers read aloud. Off until turned on.' }),
        voice: z.enum(AI_VOICE_NAMES).openapi({
            description: 'Whose voice reads them: `sulafat` and `kore` are women\'s, `charon` is a man\'s.',
        }),
    })
    .openapi('VoiceSettings');

const FLAG_404 = 'The feature is off (`assistant.enabled` or `assistant.voice`). Show no microphone.';
const MANAGE_403 = '`admin.manage` is required.';

export function registerVoicePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/assistant/transcribe',
        operationId: 'getVoiceAvailability',
        summary: 'Can the person dictate here?',
        description:
            'Ask before offering a microphone. It does not look at the person\'s agreement, which is '
            + '`user.voiceConsent` on `getCurrentUser`, nor at the allowance.',
        tags: ['Assistant'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'Whether dictation can be used, and its limits.',
            schema: z
                .object({
                    available: z.boolean(),
                    reason: z.enum(['farm_off', 'not_configured']).nullable().openapi({
                        description:
                            '`farm_off`: an owner or admin of the farm can turn it on. `not_configured`: this '
                            + 'installation has no speech service. `null` when `available`.',
                    }),
                    speaks: z.boolean().openapi({
                        description:
                            'The farm has the AI voice on: `speakAnswer` may be called. Not about dictation, and '
                            + '`available` is not about this.',
                    }),
                    limits: z.object({ maxSeconds: z.number().int(), maxBytes: z.number().int() }),
                })
                .openapi('VoiceAvailability'),
        },
        extraResponses: codedErrorResponses({ 404: FLAG_404 }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/assistant/transcribe',
        operationId: 'transcribeVoice',
        summary: 'Turn a recording into Bulgarian text',
        description:
            'Send the sound itself as the body: not a form, not base64. At most 60 seconds and 1 MB. m4a (AAC) '
            + 'is recommended; WAV, FLAC, MP3, OGG and WEBM are read too, and the bytes decide, not the '
            + '`Content-Type`. An uncompressed 16 kHz WAV reaches 1 MB after about 32 seconds.\n\n'
            + '**It only answers text.** Nothing is asked of the assistant and nothing is recorded: show the '
            + 'text, let the person correct it, and send it yourself. The text is as heard: no currency is '
            + 'converted and no number rewritten.\n\n'
            + '**Nothing is kept.** The sound and the text are not stored or logged; the answer is `no-store`. '
            + 'Names of the farm\'s blocks, parcels, products, crops and people go to the speech service with '
            + 'the sound, unless the person has the second AI switch off; for a MECHANISATOR only blocks, '
            + 'parcels and crops. A MECHANISATOR is answered 403 `OPERATOR_SCOPE` until '
            + '`assistant.mechanisators` is on.\n\n'
            + 'Cancel the request to stop it. **10 a minute**; 30 minutes a day per person over all their farms, '
            + 'and 20 hours a month per farm. A failed call uses nothing up.',
        tags: ['Assistant'],
        params: TenantParams,
        bodyContentType: 'audio/mp4',
        body: z.string().openapi({ format: 'binary' }),
        success: {
            status: 200,
            description: 'What was heard. Silence is also a 200.',
            schema: z
                .object({
                    text: z.string().openapi({ description: 'Empty when nobody was heard.' }),
                    heard: z.boolean(),
                    message: z.string().nullable().openapi({
                        description: 'A sentence to show when `heard` is false, in the caller\'s language.',
                    }),
                    uncertain: z.array(z.string()).openapi({
                        description: 'Words the service itself doubts. Empty when it gives no confidence, which is usual: empty does not mean certain.',
                    }),
                    billedSeconds: z.number().int().openapi({ description: 'Taken from the allowance.' }),
                })
                .openapi('VoiceTranscript'),
        },
        extraResponses: codedErrorResponses({
            400: '`FILE_EMPTY`, or `VOICE_TOO_LONG` (`params.limitSeconds`).',
            403:
                '`VOICE_CONSENT_REQUIRED` (`params.provider`, `params.currentVersion`): ask the person, call '
                + '`recordVoiceConsent`, send the recording again. `AI_CONSENT_REQUIRED`: the assistant\'s own '
                + 'agreement comes first. `VOICE_DISABLED_FOR_FARM`. `VOICE_LIMIT_REACHED`: `params.reason` is '
                + '`person_day` or `farm_month`, and `params.availableAt` is when it is available again; do not '
                + 'retry before that. `AI_BUDGET_EXCEEDED`, `AI_TIER_NOT_ALLOWED`, `API_KEY_FAMILY_NOT_ENABLED`.',
            404: FLAG_404,
            413: '`VOICE_TOO_LARGE` (`params.limitBytes`).',
            415: '`VOICE_FORMAT_NOT_SUPPORTED`: the bytes are not a sound this reads.',
            499: '`VOICE_CANCELLED`: the caller went away. Nobody reads this answer.',
            503:
                '`VOICE_SERVICE_FAILED`: the speech service failed or was too slow. Keep the recording and offer '
                + 'to send it again. `VOICE_UNAVAILABLE`: this installation has no speech service.',
        }),
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/assistant/speak',
        operationId: 'speakAnswer',
        summary: 'Read an answer of the assistant aloud',
        description:
            'Bulgarian text in, an MP3 out, in the voice the farm chose. Only while `getVoiceAvailability` says `speaks`.\n\n'
            + 'Send what is to be SAID: units, money and dates as words. At most 2,000 characters; send a longer '
            + 'answer in parts, at the end of a sentence, and play the first while the next is made.\n\n'
            + 'The person\'s agreement has to be to `currentVersion`: `required: false` with an older `version` '
            + 'covers dictation alone.\n\n'
            + '**Nothing is kept**, neither the text nor the sound. **30 a minute**; 40,000 characters a day per '
            + 'person over all their farms, and 400,000 a month per farm. A failed call uses nothing up. A MECHANISATOR '
            + 'is answered 403 `OPERATOR_SCOPE` until `assistant.mechanisators` is on.',
        tags: ['Assistant'],
        params: TenantParams,
        body: SpeakAnswerSchema.openapi('SpeakAnswerRequest'),
        success: {
            status: 200,
            description: 'The sound.',
            content: { 'audio/mpeg': z.string().openapi({ format: 'binary' }) },
        },
        extraResponses: codedErrorResponses({
            403:
                '`SPEAK_DISABLED_FOR_FARM`: an owner or admin can turn it on. `VOICE_CONSENT_REQUIRED` and '
                + '`AI_CONSENT_REQUIRED`, as for `transcribeVoice`. `SPEAK_LIMIT_REACHED`: `params.reason` is '
                + '`person_day` or `farm_month`, with `params.availableAt`. `AI_BUDGET_EXCEEDED`, '
                + '`AI_TIER_NOT_ALLOWED`, `API_KEY_FAMILY_NOT_ENABLED`.',
            404: FLAG_404,
            503: '`SPEAK_SERVICE_FAILED`: the voice service failed or was too slow. `SPEAK_UNAVAILABLE`: there is none here.',
        }),
    });

    op(registry, {
        method: 'get',
        path: '/api/account/voice-consent',
        operationId: 'getVoiceConsent',
        summary: "Read the caller's agreement to send their voice",
        description:
            'Separate from `getAiConsent`: another company and another kind of data. The same object rides '
            + '`getCurrentUser` as `user.voiceConsent`. Per person, across every farm.',
        tags: ['Account'],
        success: { status: 200, description: 'The state.', schema: VoiceConsentStateSchema },
    });

    op(registry, {
        method: 'post',
        path: '/api/account/voice-consent',
        operationId: 'recordVoiceConsent',
        summary: "Record the caller's agreement to send their voice",
        description:
            'After the person pressed Agree. The words they agree to must say that the recording goes to '
            + '`provider`, that the names of the farm\'s blocks, parcels, products, crops and people go with it, '
            + 'that where the farm has the AI voice on the text of an answer goes there too, and that '
            + 'Agrent keeps none of it. `version` is the version of the words the client SHOWED; '
            + 'the words before the AI voice (`2026-12-24`) are still taken, and cover dictation. '
            + 'Idempotent: a repeat keeps the first timestamp.',
        tags: ['Account'],
        body: z.object({ agree: z.literal(true), version: z.string() }).openapi('RecordVoiceConsentRequest'),
        success: { status: 200, description: 'The stored state.', schema: VoiceConsentStateSchema },
        extraResponses: codedErrorResponses({
            400:
                '`VOICE_CONSENT_NOT_GIVEN`: `agree` is not `true`. `VOICE_CONSENT_VERSION_MISMATCH`: `version` is '
                + 'not the current one (`params.currentVersion`); the person must read the new words first.',
        }),
    });

    op(registry, {
        method: 'delete',
        path: '/api/account/voice-consent',
        operationId: 'withdrawVoiceConsent',
        summary: "Withdraw the caller's agreement to send their voice",
        description:
            'Works from the next request. Idempotent. `withdrawAiConsent` withdraws this one too; '
            + 'withdrawing this one leaves the assistant as it was.',
        tags: ['Account'],
        success: { status: 200, description: 'The state afterwards.', schema: VoiceConsentStateSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/voice',
        operationId: 'getVoiceSettings',
        summary: 'The farm\'s voice switches',
        description: 'Dictation is on, and the AI voice off, until an owner or admin changes them.',
        tags: ['Admin'],
        params: TenantParams,
        success: { status: 200, description: 'The switches.', schema: VoiceSettingsSchema },
        extraResponses: codedErrorResponses({ 403: MANAGE_403 }),
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/admin/voice',
        operationId: 'setVoiceSettings',
        summary: 'Turn dictation or the AI voice on or off for this farm',
        description:
            'Send what changes; what is not sent stays. `voice` counts from the next answer. With dictation on, the people of the farm may each agree to dictate, and the farm\'s names go to the speech '
            + 'service with a recording. With the AI voice on, the text of an answer goes there to be '
            + 'read aloud. Off works from the next request. Audited.',
        tags: ['Admin'],
        params: TenantParams,
        body: UpdateVoiceSettingsSchema,
        success: { status: 200, description: 'The switches as stored.', schema: VoiceSettingsSchema },
        extraResponses: codedErrorResponses({ 403: MANAGE_403 }),
    });
}
