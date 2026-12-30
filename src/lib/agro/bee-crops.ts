/**
 * Crops bees go to for nectar or pollen (#4110): the ones whose flowering makes
 * a spraying unlawful in practice as well as on paper. The law bans it over any
 * crop in flower (Закон за пчеларството, чл. 33, ал. 1); wheat or maize are left
 * out, because a note on every spraying is one nobody reads.
 *
 * Says nothing of WHEN they flower: no published dates were found, and the
 * farmer can see the field.
 */
import { registerCrop } from './register-crops';

const VISITED: ReadonlySet<string> = new Set([
    'рапица', 'слънчоглед', 'соя', 'фасул', 'тикви', 'дини', 'пъпеши', 'краставици', 'ябълки', 'круши', 'сливи',
    'череши', 'вишни', 'праскови', 'кайсии', 'ягоди', 'малини', 'лавандула', 'роза', 'люцерна',
]);
/** Those the БАБХ register's own list has no word for. */
const OTHERS = /кориандър|коландро|бадем|дюл[яи]|фацели|еспарзет|детелин|синап|анасон|резене|маточин|coriander|almond|clover|mustard/iu;

export function beesVisit(cropType: string | null | undefined): boolean {
    const crop = registerCrop(cropType);
    return crop === null ? OTHERS.test(cropType ?? '') : VISITED.has(crop);
}
