/** What a use in the БАБХ register is against (#4092). The words are written as the register writes them; every product is made up. */
import { askedOf, productsAgainst, targetsOf, type RegisterUse } from '@/lib/agro/register-targets';

const use = (productName: string, crop: string, crops: string[] = ['царевица']): RegisterUse => ({ productName, crop, crops });
const against = (uses: RegisterUse[], target: string, crop = 'царевица') => productsAgainst(uses, { crop, against: target })!;
const NONE = { only: [], withOtherWeeds: [], allWeeds: [], forItsKind: [], notClear: [], forGroupsOfCrops: [], sweetMaizeOnly: [] };

describe('the words of a use', () => {
    it.each([
        ['Царевица, сорго\nСрещу Широколистни плевели – внася се във фаза ВВСН 14', { broadleaf: true, grasses: false }],
        ['Царевица\nСрещу широколист ни плевели', { broadleaf: true, grasses: false }],
        ['Царевица\nСрешу Широко-листни плевели', { broadleaf: true, grasses: false }],
        // The first letter is a Latin one.
        ['Царевица\nСрещу eдногодишни и многогодишни широколистни плевели', { broadleaf: true, grasses: false }],
        ['Царевица (за зърно)\nОбикновен щир (Amaranthus retroflexus), прасковолистно пипериче', { broadleaf: true, grasses: false }],
        ['Рапица\nСрещу едногодишни житни ишироколистни плевели', { broadleaf: true, grasses: true }],
        ['Царевица\nСрещу едногодишни и многогодишни житни (в т.ч.балур и пирей) и някои широколистни плевели', { broadleaf: true, grasses: true }],
        ['Царевица\nСрещу едногодишни житни плевели', { broadleaf: false, grasses: true }],
        ['Пшеница\nСрещу поникнали едногодишни и многогодишни плевели', { allWeeds: true, broadleaf: false, grasses: false }],
        ['Зърнено-житни култури (пшеница)\nСрещу широколистни плевели', { broadleaf: true, grasses: false }],
        ['Царевица\nСрещу нощенки – средната част на метлицата започва да се вижда', { grasses: false, pest: true }],
        ['Пшеница\nСрещу кафява ръжда', { disease: true, pest: false }],
        ['Складове\nСрещу ръждивочервен брашнен бръмбар', { disease: false, pest: true }],
        ['Царевица\nРастежен регулатор за подобряване на растежа', { other: true, broadleaf: false, pest: false, disease: false }],
    ])('%j', (text, expected) => expect(targetsOf(text)).toMatchObject(expected));
});

describe('the owner’s question: all products for maize against broadleaf weeds', () => {
    const uses = [
        use('АЛФА 1', 'Царевица\nСрещу широколистни плевели'),
        use('БЕТА/ БЕТА ПЛЮС/ ', 'Царевица\nСрещу житни и широколистни плевели'),
        use('ВЕГА', 'Царевица\nСрещу многогодишни плевели'),
        use('ГАМА', 'Царевица\nСрещу едногодишни житни плевели'),
        use('ДЕЛТА', 'Царевица\nСрещу нощенки'),
        use('ЕПСИЛОН', 'Царевица\nВнася се във фаза ВВСН 12-16'),
        use('ЖИЛА', 'Пшеница\nСрещу широколистни плевели', ['пшеница']),
        use('ЗИРА', 'Стърнища\nСрещу едногодишни широколистни плевели', []),
        use('ИТА', 'Сладка царевица\nСрещу широколистни плевели'),
        // The crop stands after the cut, and only the register's filter saw it.
        use('КАПА', 'Соя, картофи\nСрещу широколистни плевели', ['соя', 'картофи', 'царевица']),
    ];

    it('says which are for those alone, which for others too, and what the register leaves open', () => {
        expect(against(uses, 'широколистни плевели')).toEqual({
            ...NONE,
            only: ['АЛФА 1', 'ИТА', 'КАПА'], withOtherWeeds: ['БЕТА / БЕТА ПЛЮС'], allWeeds: ['ВЕГА'],
            notClear: ['ЕПСИЛОН'], forGroupsOfCrops: ['ЗИРА'], sweetMaizeOnly: ['ИТА'],
        });
    });

    it('sweet maize alone, when it is the crop', () => {
        expect(against(uses, 'широколистни', 'сладка царевица')).toEqual({ ...NONE, only: ['ИТА'], forGroupsOfCrops: ['ЗИРА'] });
    });

    it('a product with a use for each kind is not said to be for one alone', () => {
        const both = [use('АЛФА', 'Царевица\nСрещу широколистни плевели'), use('АЛФА', 'Царевица\nСрещу житни и широколистни плевели')];
        expect(against(both, 'широколистни')).toEqual({ ...NONE, withOtherWeeds: ['АЛФА'] });
    });

    it('a use whose target is known for another use of the product is not «not clear»', () => {
        const two = [use('АЛФА', 'Царевица\nСрещу широколистни плевели'), use('АЛФА', 'Царевица\nВнася се ССПП')];
        expect(against(two, 'широколистни')).toEqual({ ...NONE, only: ['АЛФА'] });
    });
});

describe('a target by its name', () => {
    it('a weed: those that name it, and apart those for its whole kind', () => {
        const uses = [
            use('АЛФА', 'Царевица\nСрещу житни плевели (балур от коренища)'),
            use('БЕТА', 'Царевица\nСрещу многогодишни житни плевели'),
            use('ВЕГА', 'Царевица\nСрещу широколистни плевели'),
        ];
        expect(against(uses, 'срещу балура')).toEqual({ ...NONE, only: ['АЛФА'], forItsKind: ['БЕТА'] });
    });

    it('a pest written in two ways, and with an ending', () => {
        const uses = [use('АЛФА', 'Царевица\nСрещу Царевичен стъблен пробивач'), use('БЕТА', 'Царевица\nСрещу царевичен стъблопробивач'), use('ВЕГА', 'Царевица\nЛистни въшки')];
        expect(against(uses, 'царевичния стъблопробивач').only).toEqual(['АЛФА', 'БЕТА']);
        expect(against(uses, 'царевичен стъблен пробивач').only).toEqual(['АЛФА', 'БЕТА']);
        expect(against(uses, 'въшките').only).toEqual(['ВЕГА']);
    });

    it('«мана» is not «брашнеста мана», nor a part of another word', () => {
        const uses = [
            use('АЛФА', 'Домати\nСрещу мана', ['домати']), use('БЕТА', 'Домати\nСрещу брашнеста мана', ['домати']),
            use('ВЕГА', 'Домати\nСрещу трипс – за намаляване на популацията', ['домати']),
        ];
        expect(against(uses, 'мана', 'домати').only).toEqual(['АЛФА']);
        expect(against(uses, 'брашнеста мана', 'доматите').only).toEqual(['БЕТА']);
    });

    it('whole kinds, by the words farmers use', () => {
        expect(['хербициди', 'плевели', 'всички плевели', 'широколистни и житни плевели'].map((w) => askedOf(w)?.kind)).toEqual(['WEEDS', 'WEEDS', 'WEEDS', 'WEEDS']);
        expect(['болести', 'фунгициди', 'неприятели', 'инсектициди', 'житни плевели', 'двусемеделни'].map((w) => askedOf(w)?.kind))
            .toEqual(['DISEASES', 'DISEASES', 'PESTS', 'PESTS', 'GRASS_WEEDS', 'BROADLEAF_WEEDS']);
        expect([askedOf('препарати срещу'), askedOf('—')]).toEqual([null, null]);
    });

    it('a crop the register does not know is not answered', () => {
        expect(productsAgainst([], { crop: 'ананас', against: 'мана' })).toBeNull();
    });
});
