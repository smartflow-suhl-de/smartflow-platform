import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import test from 'node:test';
import { flushStream, startupLogger } from '../../scripts/startup-log.ts';

/**
 * A start that fails is a message, not a stack trace nobody received.
 *
 * The app's logger does not exist when `buildApp()` throws, so the reason has to
 * be written to stderr and the process has to wait for it. Both halves are
 * checked here against a stream that flushes slowly, because a fast one would
 * hide exactly the mistake: exiting before the pipe took the line.
 */
function slowStream(): { stream: Writable; lines: string[]; flushed: () => boolean } {
  const lines: string[] = [];
  let flushedAll = false;
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      setTimeout(() => {
        const text = String(chunk);
        if (text !== '') lines.push(text);
        else flushedAll = true;
        callback();
      }, 10);
    },
  });
  return { stream, lines, flushed: () => flushedAll };
}

test('the start reason reaches the stream as a fatal log line', async () => {
  const { stream, lines } = slowStream();
  const log = startupLogger({ level: 'info', stream });
  log.fatal({ err: new Error('db ist kaputt') }, 'API-Start fehlgeschlagen');
  await flushStream(stream);

  assert.equal(lines.length, 1, 'one line, written before the flush resolved');
  const entry = JSON.parse(lines[0]!);
  // Level 60 is fatal: a start that could not serve is not an `error` an operator
  // pages for later.
  assert.equal(entry.level, 60);
  assert.equal(entry.msg, 'API-Start fehlgeschlagen');
  assert.match(entry.err.message, /db ist kaputt/);
});

test('the flush resolves only after the stream has taken the line', async () => {
  const { stream, flushed, lines } = slowStream();
  const log = startupLogger({ level: 'info', stream });
  log.fatal('API-Start fehlgeschlagen');
  assert.equal(flushed(), false, 'nothing has left the stream yet');

  await flushStream(stream);
  assert.equal(flushed(), true);
  assert.equal(lines.length, 1, 'the line came through before the flush resolved');
});

test('a silent level still logs the start failure', async () => {
  // `silent` is the normal setting in tests and a legitimate one on a quiet host.
  // A start that dies without a reason is worse than one extra line.
  const { stream, lines } = slowStream();
  startupLogger({ level: 'silent', stream }).fatal('API-Start fehlgeschlagen');
  await flushStream(stream);

  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]!).msg, 'API-Start fehlgeschlagen');
});
