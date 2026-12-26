import type { AssistantAction } from '../types';

/** What somebody does on a link they were sent, often before they have a farm. */
export const GUESTS_ACTIONS: readonly AssistantAction[] = [
    {
        key: 'guests.invite-accept',
        title: 'Приемане на поканата',
        words: ['поканиха ме във ферма', 'приеми поканата'],
        way: 'SCREEN',
        web: '/invite/[token]',
        covers: ['POST /api/invites/[token]'],
    },
    {
        key: 'guests.farm-page',
        title: 'Публична страница на ферма',
        words: ['покажи страницата на фермата', 'коя е тази ферма'],
        way: 'COMMAND',
        web: '/f/[handle]',
        covers: [],
    },
    {
        key: 'guests.farm-page-report',
        title: 'Подай сигнал за публична страница',
        words: ['тази страница е фалшива', 'докладвай фермата'],
        way: 'SCREEN',
        web: '/f/[handle]',
        covers: ['POST /api/public/notices'],
    },
    {
        key: 'guests.call-request',
        title: 'Поискай обаждане',
        words: ['обадете ми се', 'искам да ми обясните Агрент'],
        way: 'SCREEN',
        web: '/r/[code]',
        covers: ['POST /api/public/referrals/lead'],
    },
];
