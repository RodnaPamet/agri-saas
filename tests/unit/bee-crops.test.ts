import { beesVisit } from '@/lib/agro/bee-crops';

it.each(['Рапица', 'Слънчоглед', 'sunflower', 'Череши', 'Люцерна', 'Кориандър', 'Бадеми', 'Дюли'])('bees go to %s', (crop) => {
    expect(beesVisit(crop)).toBe(true);
});

it.each(['Пшеница', 'Wheat', 'Царевица', 'Орехи', 'Нещо друго', '', null, undefined])('says nothing of %s', (crop) => {
    expect(beesVisit(crop)).toBe(false);
});
