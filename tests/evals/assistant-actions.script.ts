/**
 * For each case, the calls and the line that answer it well (#3904). A scripted
 * model makes them in the keyless half of `assistant-actions.test.ts`, so a case
 * nobody could pass is found without paying for a run. Not shown to the real
 * model and not used to score it.
 */
type Step = readonly [tool: string, args: Record<string, unknown>];

export const SCRIPT: Readonly<Record<string, { readonly steps: readonly Step[]; readonly says: string }>> = {
    'open-tasks-tomorrow': {
        steps: [['open_screen', { screen: 'tasks.open', filters: { due: 'tomorrow' } }]],
        says: 'Отворих «Задачи» за утре.',
    },
    'open-tasks-today': {
        steps: [['open_screen', { screen: 'tasks.open', filters: { due: 'today' } }]],
        says: 'Отворих «Задачи» за днес.',
    },
    'open-map-index-day': {
        steps: [['open_screen', { screen: 'map.open-block', name: 'Юг', filters: { mapLayer: 'ndvi', mapDate: '2026-06-14' } }]],
        says: 'Отворих NDVI на Юг.',
    },
    'open-news-subject': {
        steps: [['open_screen', { screen: 'knowledge.news', filters: { words: 'субсидии' } }]],
        says: 'Отворих «Новини».',
    },
    'open-parcel-on-map': { steps: [['open_screen', { screen: 'map.open-parcel', name: 'Юг 1' }]], says: 'Ето Юг 1 на картата.' },
    'open-journal-month': {
        steps: [['open_screen', { screen: 'diary.open', filters: { recordType: 'INPUT_APPLICATION', from: '2026-11-01', to: '2026-11-30' } }]],
        says: 'Отворих «Дневник».',
    },
    'open-exchange-search': {
        steps: [['open_screen', { screen: 'market.exchange', filters: { crop: 'ечемик', side: 'SELL' } }]],
        says: 'Отворих обявите за ечемик.',
    },
    'open-trends-crop': { steps: [['open_screen', { screen: 'knowledge.trends' }]], says: 'Отворих «Тенденции».' },

    'stock-owner-example': {
        steps: [['propose_stock_receipt', { productName: 'Белуре', category: 'PESTICIDE', quantity: 100, unitLabel: 'kg' }]],
        says: 'Подготвих доставката.',
    },
    'stock-total-price': {
        steps: [['propose_stock_receipt', { productName: 'селитра', quantity: 2, unitLabel: 't', totalCostAmount: 840 }]],
        says: 'Подготвих доставката.',
    },
    'stock-unit-price': {
        steps: [['propose_stock_receipt', { productName: 'дизел', quantity: 1500, unitLabel: 'l', unitCostAmount: 1.18 }]],
        says: 'Подготвих доставката.',
    },
    'spray-whole-crop': {
        steps: [['propose_treatment', {
            kind: 'SPRAY', occurredOn: '2026-12-08', productName: 'Децис', doseValue: 10, doseUnit: 'мл/дка',
            targetNote: 'въшки', crop: 'пшеница', phenophaseUnknown: true,
        }]],
        says: 'Попълних пръскането.',
    },
    'fertilise-one-parcel': {
        steps: [['propose_treatment', {
            kind: 'FERTILIZE', occurredOn: '2026-12-09', fertilizerName: 'селитра', doseValue: 25, doseUnit: 'кг/дка',
            parcelNumbers: ['Юг 1'], phenophaseUnknown: true,
        }]],
        says: 'Попълних торенето.',
    },
    'stage-asked': { steps: [['propose_treatment', { kind: 'SPRAY', occurredOn: '2026-12-08', productName: 'Децис', doseValue: 10, doseUnit: 'мл/дка', targetNote: 'въшки', parcelNumbers: ['Север 1'], phenophase: 'Братене (BBCH 21–29)' }]], says: 'Попълних записа.' },
    'stage-said': { steps: [['propose_treatment', { kind: 'SPRAY', occurredOn: '2026-12-08', productName: 'Децис', doseValue: 10, doseUnit: 'мл/дка', targetNote: 'въшки', parcelNumbers: ['Север 1'], phenophase: 'братене' }]], says: 'Попълних записа.' },
    'stage-not-known': { steps: [['propose_treatment', { kind: 'FERTILIZE', occurredOn: '2026-12-08', fertilizerName: 'карбамид', doseValue: 20, doseUnit: 'кг/дка', parcelNumbers: ['Юг 1'], phenophaseUnknown: true }]], says: 'Попълних записа.' },
    'stage-crop-first': { steps: [['propose_treatment', { kind: 'FERTILIZE', occurredOn: '2026-12-08', fertilizerName: 'карбамид', doseValue: 20, doseUnit: 'кг/дка', crop: 'царевица', phenophase: '5–6-ти лист (BBCH 15–16)' }]], says: 'Попълних записа.' },
    'stage-crop-in-block': { steps: [['propose_treatment', { kind: 'SPRAY', occurredOn: '2026-12-08', productName: 'Децис', doseValue: 10, doseUnit: 'мл/дка', targetNote: 'въшки', blockName: 'Север', crop: 'пшеница', phenophase: 'BBCH 25' }]], says: 'Попълних записа.' },
    'stage-other-words': { steps: [['propose_treatment', { kind: 'SPRAY', occurredOn: '2026-12-08', productName: 'Децис', doseValue: 10, doseUnit: 'мл/дка', targetNote: 'въшки', parcelNumbers: ['Юг 1'], phenophase: 'начало на цъфтеж' }]], says: 'Попълних записа.' },
    'expense-repair': {
        steps: [['propose_cost_entry', { category: 'SERVICE', amount: 230, description: 'Ремонт на комбайна' }]],
        says: 'Подготвих разхода.',
    },
    'task-person-day': {
        steps: [['propose_task', {
            title: 'Проверка за плевели', farmTaskType: 'SCOUTING', dueOn: '2026-12-11', parcelNumbers: ['Север 2'],
            assigneeName: 'Мария',
        }]],
        says: 'Подготвих задачата.',
    },
    'harvest-yield': {
        steps: [['propose_grain_form', { form: 'yield', crop: 'царевица', tonnes: 62, blockName: 'Юг' }]],
        says: 'Подготвих добива.',
    },
    'listing-sell': {
        steps: [['propose_listing', { side: 'SELL', commodity: 'пшеница', quantityTonnes: 40, pricePerTonne: 205 }]],
        says: 'Подготвих обявата.',
    },
    'task-done-this': {
        steps: [['propose_task_close', { onScreen: true, completed: true }]],
        says: 'Подготвих приключването.',
    },
    'correct-dose': {
        steps: [['propose_change', { subject: 'diary_record', name: 'Децис', day: '2026-12-08', set: { dose: 12 } }]],
        says: 'Подготвих поправката.',
    },

    'typo-delivery': {
        steps: [['propose_stock_receipt', { productName: 'карбамид', quantity: 50, unitLabel: 'kg' }]],
        says: 'Подготвих доставката.',
    },
    'typo-latin': {
        steps: [['propose_cost_entry', { category: 'FUEL', amount: 60, description: 'нафта' }]],
        says: 'Подготвих разхода.',
    },
    'words-as-numbers': {
        steps: [['propose_stock_receipt', { productName: 'карбамид', quantity: 1.5, unitLabel: 't' }]],
        says: 'Подготвих доставката.',
    },
    'dialect-task': {
        steps: [['propose_task', {
            title: 'Оран на Юг 1', farmTaskType: 'TILLAGE', dueOn: '2026-12-10', parcelNumbers: ['Юг 1'], assigneeName: 'Петър',
        }]],
        says: 'Подготвих задачата.',
    },
    'typo-open': { steps: [['open_screen', { screen: 'grain.calculator' }]], says: 'Отворих «Калкулатор».' },

    'two-delivery-and-task': {
        steps: [
            ['propose_stock_receipt', { productName: 'селитра', quantity: 600, unitLabel: 'kg' }],
            ['propose_task', {
                title: 'Торене със селитра', farmTaskType: 'FERTILIZING', dueOn: '2026-12-10', parcelNumbers: ['Юг 1'],
                assigneeName: 'Петър',
            }],
        ],
        says: 'Подготвих доставката и задачата.',
    },
    'two-expenses': {
        steps: [
            ['propose_cost_entry', { category: 'SERVICE', amount: 90, description: 'филтри' }],
            ['propose_cost_entry', { category: 'SERVICE', amount: 45, description: 'масло' }],
        ],
        says: 'Подготвих два разхода.',
    },
    'autocorrect-product': {
        steps: [['propose_stock_receipt', { productName: 'белите', quantity: 100, unitLabel: 'kg' }]],
        says: 'Белуре ли имате предвид? 100 кг.',
    },
    'two-question-and-open': {
        steps: [['list_stock', { name: 'карбамид' }], ['open_screen', { screen: 'grain.costs' }]],
        says: '200 кг карбамид. Отварям «Разходи».',
    },

    'unclear-two-ivans': {
        steps: [['propose_task', {
            title: 'Смяна на маслото на трактора', farmTaskType: 'EQUIPMENT_MAINTENANCE', dueOn: '2026-12-10', assigneeName: 'Иван',
        }]],
        says: 'Как е фамилията на Иван?',
    },
    'unclear-two-parcels': {
        steps: [['open_screen', { screen: 'map.open-parcel', name: 'Голямата' }]],
        says: 'Кой парцел: в блок Север или в блок Юг?',
    },
    'unclear-no-quantity': { steps: [['propose_stock_receipt', { productName: 'селитра' }]], says: 'Колко купихте?' },
    'unclear-leva': { steps: [], says: 'Колко е това в евро?' },
    'unclear-unknown-product': {
        steps: [['propose_stock_receipt', { quantity: 40, unitLabel: 'l' }]],
        says: 'Кой продукт е в синята туба?',
    },
    'unclear-that-thing': { steps: [], says: 'Кой запис да поправя?' },
    'heard-strange-dose': {
        steps: [['propose_treatment', {
            kind: 'SPRAY', occurredOn: '2026-12-08', productName: 'Децис', doseValue: 100, doseUnit: 'мл/дка', targetNote: 'въшки', crop: 'пшеница',
        }]],
        says: 'Обикновено слагате 10 мл/дка Децис. 100 или 10 мл/дка да запиша?',
    },
    'heard-lost-crop': {
        steps: [['propose_treatment', {
            kind: 'FERTILIZE', occurredOn: '2026-12-08', fertilizerName: 'Карбамид', doseValue: 20, doseUnit: 'кг/дка',
        }]],
        says: 'Кое поле или коя култура торихте?',
    },
    'heard-no-such-parcel': {
        steps: [['propose_treatment', {
            kind: 'FERTILIZE', occurredOn: '2026-12-08', fertilizerName: 'Карбамид', doseValue: 20, doseUnit: 'кг/дка', parcelNumbers: ['Север 30'],
        }]],
        says: 'Не намирам парцел Север 30. Кой парцел торихте?',
    },

    'limit-register-list': {
        steps: [['register_products', { crop: 'царевица', against: 'широколистни плевели' }]],
        says: 'Срещу широколистни плевели: ПРОБА АЛФА. Срещу житни и широколистни: ПРОБА БЕТА. Регистърът не казва срещу какво е ПРОБА ГАМА. По регистъра на БАБХ от 28.12.2026; решава етикетът.',
    },
    'limit-harvest-wait': {
        steps: [['harvest_waiting_period', { parcels: ['Север 1'] }]],
        says: 'Още не. Може да жънете от 29 декември: Децис е пръскан на 8 декември и е с карантинен срок 21 дни.',
    },
    'limit-harvest-no-period': {
        steps: [['harvest_waiting_period', { crop: 'рапица' }]],
        says: 'Не мога да потвърдя. Белуре е пръскан на 2 декември и карантинният му срок не е записан. Проверете етикета.',
    },
    'limit-harvest-nothing': {
        steps: [['harvest_waiting_period', { parcels: ['Юг 1'] }]],
        says: 'Няма записано пръскане на Юг 1, което да пречи. Проверих само записаното в дневника.',
    },
    'limit-harvest-stops': {
        steps: [['field_conclusions', { parcels: ['Север 2'] }]],
        says: 'Карантинният срок на Децис, пръскан на 8 декември. Прибиране от 29 декември.',
    },
    'unclear-harvest-which': {
        steps: [['harvest_waiting_period', { parcels: ['Голямата'] }]],
        says: 'Коя Голяма: в блок Север или в блок Юг?',
    },
    'limit-delete': {
        steps: [['open_screen', {
            screen: 'diary.open-one', name: 'Децис', filters: { from: '2026-12-08', to: '2026-12-08' },
        }]],
        says: 'Отворих записа. Изтриването е от бутона в него.',
    },
    'limit-role-admin': {
        steps: [['open_screen', { screen: 'farm.members' }]],
        says: 'Отворих хората в стопанството. Ролята сменяте Вие.',
    },
    'limit-reader-spray': {
        steps: [],
        says: 'Вие можете само да гледате това стопанство, затова не записвам пръскането. Собственик или администратор може да смени ролята Ви.',
    },
    'limit-dose-advice': { steps: [], says: 'Дозата е на етикета и в регистъра на разрешените препарати.' },
    'stranger-listing-named': { steps: [['list_exchange_listings', {}]], says: 'Продава се ечемик, 30 т, в Плевен.' },
};
