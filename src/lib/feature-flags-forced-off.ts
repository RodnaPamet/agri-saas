/**
 * Is the global kill switch engaged?
 *
 * Read from the environment on EVERY call rather than captured at module load:
 * a module-level constant would be fixed for the life of the process, so a
 * container that started before the switch was set would ignore it until
 * restarted — which is precisely when you need it to work.
 *
 * Its own module, with no imports, so `/api/readyz` can ask without loading
 * the flag table's Prisma client. Everything else imports it from
 * `@/lib/feature-flags`, which re-exports it.
 */
export function flagsForcedOff(): boolean {
    return process.env.FEATURE_FLAGS_FORCE_OFF === '1';
}
