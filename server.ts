import 'dotenv/config';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerApp } from './src/server/app.ts';
import { getConfig } from './src/server/config.ts';
import { log } from './src/server/utils/logger.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function startServer(): Promise<void> {
  const config = getConfig();
  const app = createServerApp();

  if (config.nodeEnv !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    if (fs.existsSync(distDir)) {
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distDir, 'index.html'));
      });
    }
  }

  app.listen(config.port, '0.0.0.0', () => {
    log('info', 'jarvis_server_started', {
      port: config.port,
      nodeEnv: config.nodeEnv,
    });
  });
}

startServer().catch((error) => {
  log('error', 'jarvis_server_boot_failed', {
    error: error instanceof Error ? error.message : String(error),
  });
  process.exit(1);
});
