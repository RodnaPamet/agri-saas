/** Which page shows what an answer was read from (#4001). */
import { pageOfAnswer } from '@/app-layer/ai/assistant/answer-page';

const call = (name: string, args: object | string = {}) => ({ name, arguments: typeof args === 'string' ? args : JSON.stringify(args) });

it.each([
    ['the days asked about', call('list_farm_tasks', { due: 'overdue' }), { screen: 'tasks.open', suggestion: true, filters: { due: 'overdue' } }],
    ['every task', call('list_farm_tasks', { status: ['OPEN'] }), { screen: 'tasks.open', suggestion: true }],
])('%s', (_what, read, page) => {
    expect(pageOfAnswer([read])).toEqual(page);
});

it('is the first list that was read, and none without one', () => {
    expect(pageOfAnswer([call('list_blocks'), call('list_farm_tasks')])?.screen).toBe('tasks.open');
    expect(pageOfAnswer([call('list_blocks')])).toBeNull();
    expect(pageOfAnswer([])).toBeNull();
    // Strangers' text: nothing follows it by itself.
    expect(pageOfAnswer([call('list_exchange_listings', { sides: ['SELL'] })])).toBeNull();
    expect(pageOfAnswer([call('list_farm_tasks', 'not json')])).toBeNull();
});
