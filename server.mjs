#!/usr/bin/env node
// 维护接入服务入口：node server.mjs [--port 8787] [--input inputs.json] [--clock N]
// 环境变量：PORT、INPUT_FILE、CLOCK_ROUND。
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { MaintenanceService, DEFAULT_INPUT } from './src/service.mjs';
import { DeviceBus } from './src/device-bus.mjs';
import { createHttpServer } from './src/http.mjs';

function parseArgs(argv) {
  const opts = { port: Number(process.env.PORT || 8787), input: process.env.INPUT_FILE || DEFAULT_INPUT, clock: process.env.CLOCK_ROUND ? Number(process.env.CLOCK_ROUND) : null, peers: [] };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '--input') opts.input = resolve(argv[++i]);
    else if (a === '--clock') opts.clock = Number(argv[++i]);
    else if (a === '--peer') opts.peers.push(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('用法: node server.mjs [--port N] [--input path] [--clock round] [--peer id=host:port] [--peer host:port]');
      process.exit(0);
    }
  }
  return opts;
}

function parsePeerSpec(spec) {
  // 支持 id=host:port 或 host:port（id 取 host-port）
  let id = null;
  let target = spec;
  const eq = spec.indexOf('=');
  if (eq > 0) {
    id = spec.slice(0, eq);
    target = spec.slice(eq + 1);
  }
  const m = target.match(/^(?:\[([^\]]+)\]|([^:]+)):(\d+)$/);
  if (!m) throw new Error(`--peer 格式应为 id=host:port 或 host:port：${spec}`);
  const host = m[1] || m[2];
  const port = Number(m[3]);
  return { id: id || `peer-${host}-${port}`, host, port };
}

export async function startServer(options = {}) {
  const opts = {
    port: options.port ?? Number(process.env.PORT || 8787),
    input: options.input || process.env.INPUT_FILE || DEFAULT_INPUT,
    clock: options.clock ?? (process.env.CLOCK_ROUND ? Number(process.env.CLOCK_ROUND) : null),
  };
  const service = await MaintenanceService.fromFile(opts.input, { clockRound: opts.clock });
  const bus = new DeviceBus(service);
  service.bus = bus;
  const server = createHttpServer(service, bus);
  await new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(opts.port, '127.0.0.1', resolveListen);
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : opts.port;
  return { service, bus, server, port: actualPort };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  const opts = parseArgs(process.argv);
  startServer(opts)
    .then(async ({ server, bus, port }) => {
      console.log(JSON.stringify({ kind: 'maintenance-access-listening', host: '127.0.0.1', port, endpoints: ['/packets', '/api/plan', '/api/terminals', '/api/catalog'] }));
      for (const spec of opts.peers) {
        try {
          const peer = parsePeerSpec(spec);
          const info = await bus.register({ ...peer, role: 'device' });
          console.log(JSON.stringify({ kind: 'peer-connected', id: info.id, host: info.host, port: info.port }));
        } catch (err) {
          console.error(JSON.stringify({ kind: 'peer-connect-failed', spec, error: err.message }));
        }
      }
      const shutdown = async () => {
        try {
          bus.closeAll();
          server.close();
        } catch {
          /* noop */
        }
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    })
    .catch((err) => {
      console.error('启动失败:', err.stack || err.message);
      process.exitCode = 1;
    });
}
