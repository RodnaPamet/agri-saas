/**
 * A DELIBERATE floating promise — the positive control for #2993's type-aware
 * rules. `tests/guards/type-aware-linting-is-live.test.ts` lints this file
 * through the real config and requires `no-floating-promises` to report it.
 *
 * It is a `.fixture.ts`, not a `.test.ts`, so jest does not collect it.
 *
 * Do NOT "fix" the call below and do NOT suppress it — and do not write the
 * words of a disable directive into this file even as prose: a bare
 * `eslint-disable-next-line` is a real directive, and one written here as a
 * joke silenced the control it was commenting on. If the call is awaited, the
 * only thing that can tell a working rule from a silently dead one stops being
 * able to. The one warning it contributes is counted in `warningCeiling`.
 */
export async function assertFixtureThing(value: number): Promise<void> {
    if (value < 0) throw new Error('fixture');
}

export function fixtureCallerThatFloats(): void {
    assertFixtureThing(1);
}
