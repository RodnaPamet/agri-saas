/** Facts, rules and reasons (#4041). */
import { conclude, v, type Fact, type Rule } from '@/lib/rules/engine';

const fact = (is: string, ...of: (string | number)[]): Fact => ({ is, of });
const ANCESTORS: Rule[] = [
    { then: { is: 'above', of: [v('a'), v('b')] }, when: [{ is: 'parent', of: [v('a'), v('b')] }] },
    { then: { is: 'above', of: [v('a'), v('c')] }, when: [{ is: 'above', of: [v('a'), v('b')] }, { is: 'parent', of: [v('b'), v('c')] }] },
];

it('a rule builds on itself until nothing new follows, a circle among them', () => {
    const known = conclude([fact('parent', 'a', 'b'), fact('parent', 'b', 'c'), fact('parent', 'c', 'd'), fact('parent', 'd', 'b')], ANCESTORS);
    expect(known.all('above').filter(({ of }) => of[0] === 'a').map(({ of }) => of[1]).sort()).toEqual(['b', 'c', 'd']);
    expect(known.cut).toBe(false);
});

it('says the given facts a conclusion rests on, and no others', () => {
    const known = conclude([fact('parent', 'a', 'b'), fact('parent', 'b', 'c'), fact('parent', 'x', 'c')], ANCESTORS);
    expect(known.because(fact('above', 'a', 'c'))).toEqual([fact('parent', 'a', 'b'), fact('parent', 'b', 'c')]);
    expect(known.because(fact('parent', 'a', 'b'))).toEqual([fact('parent', 'a', 'b')]);
});

it('a condition on the values, a constant and a variable met twice all hold', () => {
    const rules: Rule[] = [
        { then: { is: 'older', of: [v('a'), v('b')] }, when: [{ is: 'age', of: [v('a'), v('x')] }, { is: 'age', of: [v('b'), v('y')] }], where: ({ x, y }) => x! > y! },
        { then: { is: 'self', of: [v('a')] }, when: [{ is: 'likes', of: [v('a'), v('a')] }] },
        { then: { is: 'fan', of: [v('a')] }, when: [{ is: 'likes', of: [v('a'), 'tea'] }] },
    ];
    const known = conclude([fact('age', 'ana', 40), fact('age', 'ivo', 30), fact('likes', 'ana', 'ana'), fact('likes', 'ivo', 'tea')], rules);
    expect(known.all('older')).toEqual([fact('older', 'ana', 'ivo')]);
    expect(known.all('self')).toEqual([fact('self', 'ana')]);
    expect(known.all('fan')).toEqual([fact('fan', 'ivo')]);
});

it('a run that is cut says so', () => {
    const chain = Array.from({ length: 60 }, (_, i) => fact('parent', i, i + 1));
    expect(conclude(chain, ANCESTORS, 100).cut).toBe(true);
    const whole = conclude(chain, ANCESTORS);
    expect([whole.cut, whole.all('above').length]).toEqual([false, (60 * 61) / 2]);
});

it('gives what a plain walk gives, on random graphs', () => {
    let seed = 7;
    const next = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
    for (let round = 0; round < 60; round += 1) {
        const size = 3 + Math.floor(next() * 7);
        const edges: Fact[] = [];
        for (let a = 0; a < size; a += 1) for (let b = 0; b < size; b += 1) if (next() < 0.2) edges.push(fact('parent', a, b));
        const closure = new Set(edges.map(({ of }) => of.join('>')));
        for (let grew = true; grew;) {
            grew = false;
            for (const one of [...closure]) for (const { of } of edges) {
                const [a, b] = one.split('>');
                if (b === String(of[0]) && !closure.has(`${a}>${of[1]}`)) { closure.add(`${a}>${of[1]}`); grew = true; }
            }
        }
        expect(new Set(conclude(edges, ANCESTORS).all('above').map(({ of }) => of.join('>')))).toEqual(closure);
    }
});
