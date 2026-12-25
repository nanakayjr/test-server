import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';

const PORT = Number(process.env.PORT || 3003);
const ROOT = path.resolve(process.env.STATIC_ROOT || process.cwd());
const HEALTH_PATH = process.env.HEALTH_PATH || '/healthz';
const API_PROXY_TARGET = process.env.API_PROXY_TARGET || '';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

function proxyRequest(req, res, targetBase) {
  const target = new URL(req.url, targetBase);
  const client = target.protocol === 'https:' ? https : http;
  const headers = {
    ...req.headers,
    host: target.host,
    'x-forwarded-for': req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
    'x-forwarded-proto': req.headers['x-forwarded-proto'] || 'http',
  };
  const upstream = client.request(target, { method: req.method, headers }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
  });
  upstream.on('error', (err) => {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Proxy error: ${err.message}` }));
  });
  req.pipe(upstream);
}

function serveFile(res, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'content-type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname;

  if (pathname === HEALTH_PATH) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, root: ROOT }));
    return;
  }

  if (API_PROXY_TARGET && pathname.startsWith('/api/')) {
    proxyRequest(req, res, API_PROXY_TARGET);
    return;
  }

  let decoded;
  try {
    decoded = decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('Bad Request');
    return;
  }

  const realRoot = fs.existsSync(ROOT) ? fs.realpathSync(ROOT) : ROOT;
  const candidate = path.resolve(realRoot, decoded || 'index.html');
  if (candidate !== realRoot && !candidate.startsWith(realRoot + path.sep)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
    const realCandidate = fs.realpathSync(candidate);
    if (realCandidate !== realRoot && !realCandidate.startsWith(realRoot + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }
    serveFile(res, realCandidate);
    return;
  }

  const indexHtml = path.join(realRoot, 'index.html');
  if (fs.existsSync(indexHtml)) {
    const realIndex = fs.realpathSync(indexHtml);
    if (realIndex === realRoot || realIndex.startsWith(realRoot + path.sep)) {
      serveFile(res, realIndex);
      return;
    }
  }

  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('Not found');
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Static SPA server listening on :${PORT} serving ${ROOT}`);
});

process.on('SIGTERM', () => server.close(() => process.exit(0)));
process.on('SIGINT', () => server.close(() => process.exit(0)));
