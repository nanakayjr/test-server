import { loadConfig } from './config.mjs';
import { IntegrationsManager } from './integrations.mjs';
import { LogManager } from './logs.mjs';
import { SecretsStore } from './secrets.mjs';
import { createControlPlaneServer } from './server.mjs';
import { ServerStore } from './store.mjs';
import { ProcessSupervisor } from './supervisor.mjs';

export function bootstrap(env = process.env, opts = {}) {
  const config = loadConfig(env);
  const secrets = new SecretsStore(config.dataDir);
  const store = new ServerStore(config, secrets);
  const logs = new LogManager(config, secrets);
  const supervisor = new ProcessSupervisor(config, store, logs);
  const integrations = new IntegrationsManager(config, secrets, store, opts);
  const server = createControlPlaneServer({ config, store, logs, supervisor, integrations });
  return { config, secrets, store, logs, supervisor, integrations, server };
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  const { config, supervisor, server } = bootstrap();
  server.listen(config.port, config.host, async () => {
    console.log(`Test Server Control Plane listening on http://${config.host}:${config.port}`);
    await supervisor.startAllAutoStart();
  });

  const shutdown = async () => {
    console.log('Shutting down Test Server Control Plane...');
    await supervisor.stopAll();
    server.closeAllConnections?.();
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
