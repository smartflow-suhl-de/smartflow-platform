/**
 * Work that runs where a throw has nowhere to go: a child process' exit or error
 * handler, a timer, a socket callback. Node ends the process on an exception in
 * such a place, and `restart: unless-stopped` turns that into a restart loop.
 *
 * Everything a tenant database can refuse — `tenant_suspended` above all — must
 * therefore cross this border instead of escaping it. It is one place on purpose:
 * the guard is about the call site, not about the error.
 */
export function guarded(
  label: string,
  work: () => void,
  log: { error(bindings: Record<string, unknown>, message: string): void },
): void {
  try {
    work();
  } catch (error) {
    log.error({ err: error }, `site worker callback failed: ${label}`);
  }
}
