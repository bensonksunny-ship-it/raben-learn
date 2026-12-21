/** Console output that only appears in `vite dev` — for spotting empty queries
 *  and permission errors without leaking noise into production. */
export function devWarn(...args: unknown[]): void {
  if (import.meta.env.DEV) console.warn('[dev]', ...args)
}
