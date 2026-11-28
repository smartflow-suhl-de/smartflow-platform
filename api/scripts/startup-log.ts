/**
 * Logging for the one case the app's own logger cannot cover: `buildApp()`
 * threw, so there is no `app.log` yet.
 *
 * The reason a start failed is the only thing an operator has to work with, and
 * it is the easiest thing to lose: stderr inside a container is an asynchronous
 * pipe, so `console.error(…)` followed by `process.exit()` can drop the line
 * before the kernel gets it. The message therefore goes through the same pino
 * setup the app would have used, and the process waits until the pipe has taken
 * it.
 */
import Fastify from 'fastify';

export interface StartupLoggerOptions {
  /** The configured level; `silent` would swallow the very reason we log. */
  level: string;
  stream?: NodeJS.WritableStream;
}

export function startupLogger({ level, stream = process.stderr }: StartupLoggerOptions) {
  // A logger-only instance: Fastify builds pino from its options, and nothing
  // here listens. `pino` itself is fastify's dependency, not ours, so this is the
  // supported way to get the same logger without adding a runtime dependency.
  return Fastify({
    logger: { level: level === 'silent' ? 'info' : level, stream },
  }).log;
}

/**
 * Resolves once everything written to the stream before this call has left it.
 * `write('')` is queued behind the log line; its callback fires after the flush.
 */
export function flushStream(
  stream: Pick<NodeJS.WritableStream, 'write'> = process.stderr,
): Promise<void> {
  return new Promise((resolve) => {
    stream.write('', () => resolve());
  });
}
