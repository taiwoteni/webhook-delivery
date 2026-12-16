import { loadConfig } from './config.ts';
import { createService } from './service.ts';

const config = loadConfig();
const service = await createService(config);
const { app } = service;

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    app.log.info({ signal }, 'shutting down: finishing requests in flight');
    void service.close().finally(() => process.exit(0));
  });
}

await app.listen({ host: config.HOST, port: config.PORT });
app.log.info({ role: config.ROLE, limits: config.REDIS_URL ? 'redis' : 'memory' }, 'ready');
