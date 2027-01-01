/**
 * EPPO's code of a crop, which Regulation (EU) 2023/564 asks a spraying record to
 * name it by (#4141). Each was read at gd.eppo.int on 1 January 2027.
 *
 * The code of the species: whether the wheat is a winter one is not recorded, so
 * TRZAX and not TRZAW. Null for what is not one crop here (a mixture, a name
 * of the farm's own): a wrong code is worse than none.
 */
import { cropsOfUse } from './register-crops';

/** By the names `cropsOfUse` answers with. */
const CODES: Readonly<Record<string, string>> = {
    пшеница: 'TRZAX', ечемик: 'HORVX', рапица: 'BRSNN', царевица: 'ZEAMX', слънчоглед: 'HELAN', грах: 'PIBSX',
    соя: 'GLXMA', овес: 'AVESA', ръж: 'SECCE', леща: 'LENCU', тритикале: 'TTLSS', нахут: 'CIEAR',
    фасул: 'PHSVX', картофи: 'SOLTU', домати: 'LYPES', пипер: 'CPSAN', патладжан: 'SOLME', краставици: 'CUMSA',
    тикви: '1CUUG', дини: 'CITLA', пъпеши: 'CUMME', лук: 'ALLCE', чесън: 'ALLSA', моркови: 'DAUCS',
    зеле: 'BRSOL', марули: 'LACSA', лозя: 'VITVI', ябълки: 'MABSD', круши: 'PYUCO', сливи: 'PRNDO',
    череши: 'PRNAV', вишни: 'PRNCE', праскови: 'PRNPS', кайсии: 'PRNAR', ягоди: 'FRAAN', малини: 'RUBID',
    орехи: 'IUGRE', лешници: 'CYLAV', лавандула: 'LAVSS', роза: 'ROSDM', люцерна: 'MEDSA', тютюн: 'NIOTA',
    цвекло: 'BEAVX', памук: 'GOSHI', ориз: 'ORYSA', сорго: 'SORVU', ливади: '3GRAC',
};

/** Another species under the same Bulgarian word. */
const NAMED_APART: ReadonlyArray<readonly [RegExp, string]> = [
    [/твърд\p{L}* пшениц|пшениц\p{L}* твърд|durum/iu, 'TRZDU'],
    [/нектарин/iu, 'PRNPN'],
];

export function eppoCode(crop: string | null | undefined): string | null {
    if (!crop) return null;
    const { named } = cropsOfUse(crop);
    if (named.length !== 1) return null;
    return NAMED_APART.find(([words]) => words.test(crop))?.[1] ?? CODES[named[0]] ?? null;
}
