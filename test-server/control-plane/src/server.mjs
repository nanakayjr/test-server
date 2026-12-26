import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, serverWorkspace } from './config.mjs';
import { deploySource, extractArchiveFile, runBuildSteps } from './deployer.mjs';
import { getSystemTelemetry } from './telemetry.mjs';

const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const INGRESS_IPS = new Set(['172.30.32.2', '::ffff:172.30.32.2']);
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

function readBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new HttpError(413, 'Payload too large.'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function streamBodyToFile(req, destPath, maxBytes) {
  return new Promise((resolve, reject) => {
    let total = 0;
    let settled = false;
    const out = fs.createWriteStream(destPath);
    const fail = (err) => {
      if (settled) return;
      settled = true;
      out.destroy();
      try { fs.rmSync(destPath, { force: true }); } catch {}
      reject(err);
    };
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        fail(new HttpError(413, 'Payload too large (max 100 MB).'));
      }
    });
    req.on('aborted', () => fail(new HttpError(499, 'Upload aborted by client.')));
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      if (!settled) {
        settled = true;
        resolve(total);
      }
    });
    req.pipe(out);
  });
}

async function readJson(req) {
  const buf = await readBody(req, MAX_JSON_BYTES);
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
}

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'SAMEORIGIN',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'self'",
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' });
  res.end(body);
}

function enrichServer(config, supervisor, pubServer) {
  return {
    ...pubServer,
    internalUrl: `http://${config.addonHostname}:${pubServer.port}`,
    runtimeState: supervisor.getRuntimeState(pubServer.id),
  };
}

export function createControlPlaneServer({ config, store, logs, supervisor, integrations }) {
  return http.createServer(async (req, res) => {
    try {
      const remoteIp = req.socket.remoteAddress || '';
      if (config.ingressOnly && !INGRESS_IPS.has(remoteIp)) {
        sendJson(res, 403, { error: 'Control plane is restricted to Home Assistant Ingress.' });
        return;
      }

      const url = new URL(req.url, 'http://localhost');
      const pathname = url.pathname;
      const method = req.method || 'GET';

      if (pathname === '/api/system' && method === 'GET') {
        const system = getSystemTelemetry(
          config.addonHostname,
          supervisor.getRunningCount(),
          store.listRaw().length,
        );
        sendJson(res, 200, system);
        return;
      }

      if (pathname === '/api/integrations' && method === 'GET') {
        sendJson(res, 200, integrations.getPublicSettings());
        return;
      }

      if (pathname === '/api/integrations' && method === 'PUT') {
        const body = await readJson(req);
        sendJson(res, 200, integrations.updateSettings(body));
        return;
      }

      if (pathname === '/api/servers' && method === 'GET') {
        const servers = store.list().map((s) => enrichServer(config, supervisor, s));
        sendJson(res, 200, { servers });
        return;
      }

      if (pathname === '/api/servers' && method === 'POST') {
        const body = await readJson(req);
        const created = store.create(body);
        sendJson(res, 201, enrichServer(config, supervisor, created));
        return;
      }

      const match = pathname.match(/^\/api\/servers\/([^/]+)(?:\/(.+))?$/);
      if (match) {
        let id;
        try {
          id = decodeURIComponent(match[1]);
        } catch {
          throw new HttpError(400, 'Invalid URL encoding in server id.');
        }
        const sub = match[2] || '';

        if (!sub && method === 'GET') {
          sendJson(res, 200, enrichServer(config, supervisor, store.getPublic(id)));
          return;
        }
        if (!sub && method === 'PUT') {
          const body = await readJson(req);
          const updated = store.update(id, body);
          sendJson(res, 200, enrichServer(config, supervisor, updated));
          return;
        }
        if (!sub && method === 'DELETE') {
          const server = store.getRaw(id);
          await supervisor.remove(id);
          const cleanup = {};
          if (url.searchParams.get('dropDb') === '1') {
            cleanup.postgres = await integrations.dropPostgresDbAndRole(server);
          }
          if (url.searchParams.get('removeCloudflare') === '1') {
            cleanup.cloudflare = await integrations.removeCloudflareDomains(server);
          }
          const { root } = serverWorkspace(config, id);
          store.remove(id);
          logs.deleteServer(id);
          fs.rmSync(root, { recursive: true, force: true });
          if (url.searchParams.get('cleanShare') === '1') {
            const sharePath = path.join(config.shareDir, id);
            if (fs.existsSync(sharePath)) {
              fs.rmSync(sharePath, { recursive: true, force: true });
              cleanup.shareDeleted = true;
            }
          }
          sendJson(res, 200, { deleted: id, cleanup });
          return;
        }
        if (sub === 'start' && method === 'POST') {
          const state = await supervisor.start(id);
          sendJson(res, 200, state);
          return;
        }
        if (sub === 'stop' && method === 'POST') {
          const state = await supervisor.stop(id);
          sendJson(res, 200, state);
          return;
        }
        if (sub === 'restart' && method === 'POST') {
          const state = await supervisor.restart(id);
          sendJson(res, 200, state);
          return;
        }
        if (sub === 'deploy' && method === 'POST') {
          const server = store.getRaw(id);
          await supervisor.stop(id);
          await deploySource(config, store, logs, server);
          if (url.searchParams.get('build') !== '0') {
            await runBuildSteps(config, store, logs, server);
          }
          sendJson(res, 200, { ok: true });
          return;
        }
        if (sub === 'build' && method === 'POST') {
          const server = store.getRaw(id);
          await supervisor.stop(id);
          await runBuildSteps(config, store, logs, server);
          sendJson(res, 200, { ok: true });
          return;
        }
        if (sub === 'upload' && method === 'POST') {
          const server = store.getRaw(id);
          const filename = url.searchParams.get('filename') || 'upload.tar.gz';
          const lower = filename.toLowerCase();
          if (!lower.endsWith('.zip') && !lower.endsWith('.tar.gz') && !lower.endsWith('.tgz')) {
            throw new HttpError(400, 'Only .zip, .tar.gz, and .tgz archives are supported.');
          }
          const { root } = serverWorkspace(config, id);
          fs.mkdirSync(root, { recursive: true });
          const tmpArchive = path.join(root, lower.endsWith('.zip') ? `upload-${Date.now()}.zip` : `upload-${Date.now()}.tar.gz`);
          await streamBodyToFile(req, tmpArchive, MAX_UPLOAD_BYTES);
          await supervisor.stop(id);
          const { fileCount, bytes } = await extractArchiveFile(config, logs, server, tmpArchive, filename);
          sendJson(res, 200, { ok: true, bytes, fileCount });
          return;
        }
        if (sub === 'provision-db' && method === 'POST') {
          const body = await readJson(req);
          const result = await integrations.provisionPostgresDb(id, body);
          sendJson(res, 200, { ...result, server: enrichServer(config, supervisor, result.server) });
          return;
        }
        if (sub === 'sync-domains' && method === 'POST') {
          const body = await readJson(req);
          const result = await integrations.syncCloudflareDomains(id, body.domains);
          sendJson(res, 200, { ...result, server: enrichServer(config, supervisor, result.server) });
          return;
        }
        if (sub === 'logs' && method === 'GET') {
          store.getRaw(id);
          const stream = url.searchParams.get('stream') || 'all';
          const lines = logs.getLines(id, stream);
          if (url.searchParams.get('download') === '1') {
            const text = lines.map((l) => `[${l.ts}] [${l.stream}] ${l.text}`).join('\n');
            res.writeHead(200, {
              'content-type': 'text/plain; charset=utf-8',
              'content-disposition': `attachment; filename="${id}-logs.txt"`,
            });
            res.end(text);
            return;
          }
          sendJson(res, 200, { lines });
          return;
        }
        if (sub === 'logs' && method === 'DELETE') {
          store.getRaw(id);
          logs.clear(id);
          sendJson(res, 200, { cleared: true });
          return;
        }
        if (sub === 'logs/stream' && method === 'GET') {
          store.getRaw(id);
          res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            connection: 'keep-alive',
            'x-accel-buffering': 'no',
          });
          for (const entry of logs.getLines(id, 'all')) {
            res.write(`data: ${JSON.stringify(entry)}\n\n`);
          }
          const unsub = logs.subscribe(id, (entry) => {
            res.write(`data: ${JSON.stringify(entry)}\n\n`);
          });
          const keepAlive = setInterval(() => res.write(': ping\n\n'), 15000);
          req.on('close', () => {
            clearInterval(keepAlive);
            unsub();
          });
          return;
        }
      }

      // Serve Ingress Web UI static assets
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const candidate = path.resolve(PUBLIC_DIR, rel);
      const filePath = candidate.startsWith(PUBLIC_DIR + path.sep) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()
        ? candidate
        : path.join(PUBLIC_DIR, 'index.html');
      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        'cache-control': 'no-store',
        'content-type': MIME[ext] || 'application/octet-stream',
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      const status = err instanceof HttpError ? err.statusCode : 500;
      sendJson(res, status, { error: err.message || 'Internal server error' });
    }
  });
}
