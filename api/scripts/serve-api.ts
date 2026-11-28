/** Starts the API. */
import { buildApp } from '../src/kernel/app.ts';
import { ensureDataDir, loadConfig } from '../src/kernel/config.ts';

const config = loadConfig();
ensureDataDir(config);

/**
 * Startup is the one place a single bad database may not decide everything.
 *
 * A plugin that throws while registering used to end the process before anyone
 * could log in - an operator could not even open the panel to see which tenant is
 * broken, and `restart: unless-stopped` turned that into a loop. The error is
 * logged and the process still exits non-zero, because an API that never
 * listened is not a healthy API; it just exits with a reason in the log instead
 * of an unhandled rejection.
 */
let app: Awaited<ReturnType<typeof buildApp>>['app'];
try {
  ({ app } = await buildApp({ config }));
} catch (error) {
  console.error('API-Start fehlgeschlagen:', error);
  process.exit(1);
}

try {
  await app.listen({ host: config.host, port: config.port });
  app.log.info(`API bereit: http://${config.host}:${config.port}/api/v1/health`);
} catch (error) {
  app.log.error(error);
  process.exit(1);
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    void app.close().then(() => process.exit(0));
  });
}
