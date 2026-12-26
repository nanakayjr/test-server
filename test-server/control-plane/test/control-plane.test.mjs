import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { prepareGitAuth } from '../src/deployer.mjs';
import { bootstrap } from '../src/index.mjs';

async function waitForStatus(baseUrl, id, expected, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/servers/${id}`);
    const data = await res.json();
    if (data.runtimeState?.status === expected) return data;
    await new Promise((r) => setTimeout(r, 150));
  }
  const finalRes = await fetch(`${baseUrl}/api/servers/${id}`);
  const finalData = await finalRes.json();
  throw new Error(`Timed out waiting for ${id} to be ${expected} (got ${finalData.runtimeState?.status})`);
}

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

test('multi-server concurrency, port conflict 409, secret hygiene, and reboot recovery', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-server-it-'));
  const env = {
    DATA_DIR: dataDir,
    INGRESS_ONLY: '0',
    HEALTH_INTERVAL_MS: '300',
    HEALTH_TIMEOUT_MS: '1000',
    ADDON_HOSTNAME: 'local-test-server',
  };

  const app = bootstrap(env);
  const baseUrl = await listen(app.server);

  try {
    // 1. Create Node, Python, and Static SPA servers
    const secretVal = 'super-secret-db-pass-9988';
    const nodeRes = await fetch(`${baseUrl}/api/servers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'node-app',
        name: 'Node App',
        runtime: 'node',
        source: { type: 'archive' },
        port: 13001,
        extraTcpPorts: [17001],
        healthPath: '/healthz',
        autoStart: true,
        memoryLimitMb: 256,
        startCmd: 'node server.mjs',
        env: { PUBLIC_VAR: 'hello', DATABASE_URL: secretVal },
        secretKeys: ['DATABASE_URL'],
      }),
    });
    assert.equal(nodeRes.status, 201);
    const nodeCreated = await nodeRes.json();
    assert.equal(nodeCreated.env.DATABASE_URL, '********');
    assert.equal(nodeCreated.env.PUBLIC_VAR, 'hello');

    // Verify plaintext secret is NOT in servers.json or secrets.enc
    const serversJsonRaw = fs.readFileSync(path.join(dataDir, 'servers.json'), 'utf8');
    const secretsEncRaw = fs.readFileSync(path.join(dataDir, 'secrets.enc'), 'utf8');
    assert.equal(serversJsonRaw.includes(secretVal), false);
    assert.equal(secretsEncRaw.includes(secretVal), false);

    // 2. Port conflict rejection (409)
    const conflictRes = await fetch(`${baseUrl}/api/servers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'conflict-app',
        name: 'Conflict App',
        runtime: 'node',
        port: 13001,
        startCmd: 'node server.mjs',
      }),
    });
    assert.equal(conflictRes.status, 409);

    // Create Python server
    const pyRes = await fetch(`${baseUrl}/api/servers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'py-app',
        name: 'Python App',
        runtime: 'python',
        source: { type: 'archive' },
        port: 13002,
        healthPath: '/healthz',
        autoStart: false,
        startCmd: 'python server.py',
      }),
    });
    assert.equal(pyRes.status, 201);

    // Create Static SPA server (uses built-in static-server.mjs)
    const staticRes = await fetch(`${baseUrl}/api/servers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'static-app',
        name: 'Static App',
        runtime: 'static',
        source: { type: 'archive' },
        port: 13003,
        healthPath: '/healthz',
        autoStart: true,
      }),
    });
    assert.equal(staticRes.status, 201);

    // Seed tiny runnable scripts into each workspace
    const nodeRepo = path.join(dataDir, 'apps', 'node-app', 'repo');
    fs.mkdirSync(nodeRepo, { recursive: true });
    fs.writeFileSync(
      path.join(nodeRepo, 'server.mjs'),
      `import http from 'node:http';
       console.log('Booting with secret=' + process.env.DATABASE_URL);
       const s = http.createServer((req, res) => { res.writeHead(200); res.end('node-ok'); });
       s.listen(Number(process.env.PORT), '127.0.0.1');
       process.on('SIGTERM', () => s.close(() => process.exit(0)));`,
    );

    const pyRepo = path.join(dataDir, 'apps', 'py-app', 'repo');
    fs.mkdirSync(pyRepo, { recursive: true });
    fs.writeFileSync(
      path.join(pyRepo, 'server.py'),
      `import os, http.server, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.end_headers(); self.wfile.write(b'py-ok')
    def log_message(self, *args): pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(('127.0.0.1', int(os.environ['PORT'])), H) as srv:
    srv.serve_forever()`,
    );

    const staticRepo = path.join(dataDir, 'apps', 'static-app', 'repo');
    fs.mkdirSync(staticRepo, { recursive: true });
    fs.writeFileSync(path.join(staticRepo, 'index.html'), '<h1>Static OK</h1>');

    // Start all 3 concurrently
    await Promise.all([
      fetch(`${baseUrl}/api/servers/node-app/start`, { method: 'POST' }),
      fetch(`${baseUrl}/api/servers/py-app/start`, { method: 'POST' }),
      fetch(`${baseUrl}/api/servers/static-app/start`, { method: 'POST' }),
    ]);

    await Promise.all([
      waitForStatus(baseUrl, 'node-app', 'RUNNING'),
      waitForStatus(baseUrl, 'py-app', 'RUNNING'),
      waitForStatus(baseUrl, 'static-app', 'RUNNING'),
    ]);

    // Verify all 3 respond concurrently
    const [r1, r2, r3] = await Promise.all([
      fetch('http://127.0.0.1:13001/healthz').then((r) => r.text()),
      fetch('http://127.0.0.1:13002/healthz').then((r) => r.text()),
      fetch('http://127.0.0.1:13003/').then((r) => r.text()),
    ]);
    assert.equal(r1, 'node-ok');
    assert.equal(r2, 'py-ok');
    assert.equal(r3, '<h1>Static OK</h1>');

    // Verify secret was scrubbed from node-app logs
    const logsRes = await fetch(`${baseUrl}/api/servers/node-app/logs`);
    const logsData = await logsRes.json();
    const combined = logsData.lines.map((l) => l.text).join('\n');
    assert.equal(combined.includes(secretVal), false);
    assert.equal(combined.includes('[REDACTED]'), true);

    // Stop py-app and verify node-app & static-app remain RUNNING
    await fetch(`${baseUrl}/api/servers/py-app/stop`, { method: 'POST' });
    await waitForStatus(baseUrl, 'py-app', 'STOPPED');
    const [nCheck, sCheck] = await Promise.all([
      fetch('http://127.0.0.1:13001/healthz'),
      fetch('http://127.0.0.1:13003/healthz'),
    ]);
    assert.equal(nCheck.status, 200);
    assert.equal(sCheck.status, 200);
  } finally {
    await app.supervisor.stopAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
  }

  // 3. Reboot recovery: new control plane instance auto-starts autoStart=true servers only
  const app2 = bootstrap(env);
  const baseUrl2 = await listen(app2.server);
  try {
    await app2.supervisor.startAllAutoStart();
    await Promise.all([
      waitForStatus(baseUrl2, 'node-app', 'RUNNING'),
      waitForStatus(baseUrl2, 'static-app', 'RUNNING'),
    ]);
    const pyState = await fetch(`${baseUrl2}/api/servers/py-app`).then((r) => r.json());
    assert.equal(pyState.runtimeState.status, 'STOPPED');
  } finally {
    await app2.supervisor.stopAll();
    app2.server.closeAllConnections?.();
    await new Promise((r) => app2.server.close(r));
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('ingress-only mode rejects non-ingress IP with 403', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-server-ingress-'));
  const app = bootstrap({ DATA_DIR: dataDir, INGRESS_ONLY: '1' });
  const baseUrl = await listen(app.server);
  try {
    const res = await fetch(`${baseUrl}/api/system`);
    assert.equal(res.status, 403);
  } finally {
    await app.supervisor.stopAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('security hardening: partial PUT preserves secrets, SSRF/git/URL/tar-slip blocked, headers set', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-server-sec-'));
  const app = bootstrap({ DATA_DIR: dataDir, INGRESS_ONLY: '0', PORT: '8099' });
  const baseUrl = await listen(app.server);
  try {
    // 1. Security headers + malformed URL returns 400
    const badUrlRes = await fetch(`${baseUrl}/api/servers/%E0%A4%A`);
    assert.equal(badUrlRes.status, 400);
    assert.equal(badUrlRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(badUrlRes.headers.get('x-frame-options'), 'SAMEORIGIN');
    assert.ok(badUrlRes.headers.get('content-security-policy')?.includes("script-src 'self'"));

    // 2. Reject SSRF apiProxyTarget (HA Supervisor and control plane)
    for (const target of ['http://supervisor/core', 'http://172.30.32.2:80', 'http://127.0.0.1:8099']) {
      const r = await fetch(`${baseUrl}/api/servers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'ssrf-test', runtime: 'static', apiProxyTarget: target }),
      });
      assert.equal(r.status, 400, `Expected 400 for apiProxyTarget=${target}`);
    }

    // 3. Reject Git protocol/argument injection
    for (const badSource of [
      { type: 'git', repoUrl: 'file:///etc/passwd', branch: 'main' },
      { type: 'git', repoUrl: '--upload-pack=id', branch: 'main' },
      { type: 'git', repoUrl: 'https://github.com/org/repo.git', branch: '-evil' },
    ]) {
      const r = await fetch(`${baseUrl}/api/servers`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'git-bad', runtime: 'node', source: badSource, startCmd: 'node a.js' }),
      });
      assert.equal(r.status, 400);
    }

    // 4. Partial PUT preserves existing encrypted secrets
    const createRes = await fetch(`${baseUrl}/api/servers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: 'sec-app',
        name: 'Original Name',
        runtime: 'node',
        startCmd: 'node a.js',
        env: { API_KEY: 'top-secret-value-123' },
        secretKeys: ['API_KEY'],
      }),
    });
    assert.equal(createRes.status, 201);

    const putRes = await fetch(`${baseUrl}/api/servers/sec-app`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Renamed App' }),
    });
    assert.equal(putRes.status, 200);
    const updated = await putRes.json();
    assert.equal(updated.name, 'Renamed App');
    assert.equal(updated.env.API_KEY, '********');
    assert.equal(app.secrets.getServerSecrets('sec-app').API_KEY, 'top-secret-value-123');

    // 5. Reject path-traversal archive upload (tar-slip)
    // Build a minimal POSIX tar header with entry "../escape.txt"
    const tarBuf = Buffer.alloc(1536, 0);
    tarBuf.write('../escape.txt', 0, 'utf8');
    tarBuf.write('0000644\0', 100, 'utf8');
    tarBuf.write('0000000\0', 108, 'utf8');
    tarBuf.write('0000000\0', 116, 'utf8');
    tarBuf.write('00000000005\0', 124, 'utf8');
    tarBuf.write('00000000000\0', 136, 'utf8');
    tarBuf.write('        ', 148, 'utf8');
    tarBuf.write('0', 156, 'utf8');
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += tarBuf[i];
    tarBuf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 'utf8');
    tarBuf.write('hello', 512, 'utf8');

    const uploadRes = await fetch(`${baseUrl}/api/servers/sec-app/upload?filename=evil.tar.gz`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: tarBuf,
    });
    assert.equal(uploadRes.status, 400);
    assert.equal(fs.existsSync(path.join(dataDir, 'apps', 'sec-app', 'escape.txt')), false);

    // 6. Valid tar archive upload extracts cleanly into repo/
    const goodTar = Buffer.alloc(1536, 0);
    goodTar.write('index.html', 0, 'utf8');
    goodTar.write('0000644\0', 100, 'utf8');
    goodTar.write('0000000\0', 108, 'utf8');
    goodTar.write('0000000\0', 116, 'utf8');
    goodTar.write('00000000013\0', 124, 'utf8');
    goodTar.write('00000000000\0', 136, 'utf8');
    goodTar.write('        ', 148, 'utf8');
    goodTar.write('0', 156, 'utf8');
    let goodSum = 0;
    for (let i = 0; i < 512; i++) goodSum += goodTar[i];
    goodTar.write(goodSum.toString(8).padStart(6, '0') + '\0 ', 148, 'utf8');
    goodTar.write('<h1>Ok</h1>', 512, 'utf8');

    const goodUpload = await fetch(`${baseUrl}/api/servers/sec-app/upload?filename=good.tar.gz`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: goodTar,
    });
    assert.equal(goodUpload.status, 200);
    assert.equal(fs.readFileSync(path.join(dataDir, 'apps', 'sec-app', 'repo', 'index.html'), 'utf8'), '<h1>Ok</h1>');

    // 7. Nested top-level folder inside archive is automatically unwrapped into repo/
    const nestedTar = Buffer.alloc(1536, 0);
    nestedTar.write('my-app/requirements.txt', 0, 'utf8');
    nestedTar.write('0000644\0', 100, 'utf8');
    nestedTar.write('0000000\0', 108, 'utf8');
    nestedTar.write('0000000\0', 116, 'utf8');
    nestedTar.write('00000000007\0', 124, 'utf8');
    nestedTar.write('00000000000\0', 136, 'utf8');
    nestedTar.write('        ', 148, 'utf8');
    nestedTar.write('0', 156, 'utf8');
    let nestedSum = 0;
    for (let i = 0; i < 512; i++) nestedSum += nestedTar[i];
    nestedTar.write(nestedSum.toString(8).padStart(6, '0') + '\0 ', 148, 'utf8');
    nestedTar.write('fastapi', 512, 'utf8');

    const nestedUpload = await fetch(`${baseUrl}/api/servers/sec-app/upload?filename=nested.tar.gz`, {
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: nestedTar,
    });
    assert.equal(nestedUpload.status, 200);
    assert.equal(fs.readFileSync(path.join(dataDir, 'apps', 'sec-app', 'repo', 'requirements.txt'), 'utf8'), 'fastapi');
  } finally {
    await app.supervisor.stopAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('integrations: encrypted settings, Postgres auto-provisioning, and Cloudflare Tunnel + DNS sync', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-server-integ-'));
  const psqlCalls = [];
  const cfCalls = [];

  const mockExecPsql = async ({ host, port, adminUser, adminPassword, sql }) => {
    psqlCalls.push({ host, port, adminUser, adminPassword, sql });
    return ''; // role/db do not exist yet
  };

  const mockFetch = async (url, init = {}) => {
    cfCalls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (url.includes('/cfd_tunnel/') && (init.method || 'GET') === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: {
            config: {
              ingress: [
                { hostname: 'ha.example.com', service: 'http://homeassistant:8123' },
                { service: 'http_status:404' },
              ],
            },
          },
        }),
      };
    }
    if (url.includes('/dns_records?')) {
      const hasRec = cfCalls.some((c) => c.method === 'POST' && c.url.includes('/dns_records'));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          result: hasRec ? [{ id: 'dns-rec-1', content: 'tunn12345678.cfargotunnel.com' }] : [],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ success: true, result: { id: 'ok' } }) };
  };

  const app = bootstrap(
    { DATA_DIR: dataDir, INGRESS_ONLY: '0', ADDON_HOSTNAME: 'local-test-server' },
    { execPsql: mockExecPsql, fetchFn: mockFetch },
  );
  const baseUrl = await listen(app.server);

  try {
    // 1. Save Postgres & Cloudflare settings; verify secrets are masked and encrypted
    const saveRes = await fetch(`${baseUrl}/api/integrations`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        postgres: { host: 'db21ed7f-postgres-latest', port: 5432, adminUser: 'postgres', adminPassword: 'pg-admin-secret' },
        cloudflare: { accountId: 'acct12345678', tunnelId: 'tunn12345678', zoneId: 'zone12345678', apiToken: 'cf-token-secret' },
      }),
    });
    assert.equal(saveRes.status, 200);
    const saved = await saveRes.json();
    assert.equal(saved.postgres.adminPassword, '********');
    assert.equal(saved.cloudflare.apiToken, '********');
    assert.equal(saved.postgres.configured, true);
    assert.equal(saved.cloudflare.configured, true);

    // Partial update preserves masked credentials
    const partialRes = await fetch(`${baseUrl}/api/integrations`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ postgres: { port: 5432 } }),
    });
    assert.equal(partialRes.status, 200);
    const partial = await partialRes.json();
    assert.equal(partial.postgres.adminPassword, '********');
    assert.equal(partial.cloudflare.apiToken, '********');

    // Create a server
    const srvRes = await fetch(`${baseUrl}/api/servers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'app1', name: 'App 1', runtime: 'node', port: 13010, startCmd: 'node a.js' }),
    });
    assert.equal(srvRes.status, 201);

    // 2. Reject reserved / unsafe DB names
    for (const badDb of ['homeassistant', 'postgres', 'bad;DROP TABLE x']) {
      const r = await fetch(`${baseUrl}/api/servers/app1/provision-db`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dbName: badDb }),
      });
      assert.equal(r.status, 400);
    }

    // Provision valid DB and verify encrypted DATABASE_URL is attached to server
    const provRes = await fetch(`${baseUrl}/api/servers/app1/provision-db`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dbName: 'app_1_dev' }),
    });
    assert.equal(provRes.status, 200);
    const provData = await provRes.json();
    assert.equal(provData.dbName, 'app_1_dev');
    assert.equal(provData.roleName, 'app_1');
    assert.equal(provData.server.env.DATABASE_URL, '********');
    assert.ok(psqlCalls.some((c) => c.sql.includes('CREATE ROLE "app_1"')));
    assert.ok(psqlCalls.some((c) => c.sql.includes('CREATE DATABASE "app_1_dev" OWNER "app_1"')));
    const runtimeDbUrl = app.secrets.getServerSecrets('app1').DATABASE_URL;
    assert.match(runtimeDbUrl, /^postgres:\/\/app_1:[0-9a-f]{48}@db21ed7f-postgres-latest:5432\/app_1_dev$/);

    // 3. Reject invalid domain
    const badDomRes = await fetch(`${baseUrl}/api/servers/app1/sync-domains`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domains: ['not a domain!'] }),
    });
    assert.equal(badDomRes.status, 400);

    // Sync valid domain to Cloudflare Tunnel + DNS
    const syncRes = await fetch(`${baseUrl}/api/servers/app1/sync-domains`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ domains: ['app1.example.com'] }),
    });
    assert.equal(syncRes.status, 200);
    const syncData = await syncRes.json();
    assert.equal(syncData.syncedToCloudflare, true);
    assert.deepEqual(syncData.domains, ['app1.example.com']);

    const putTunnel = cfCalls.find((c) => c.method === 'PUT' && c.url.includes('/cfd_tunnel/'));
    assert.ok(putTunnel);
    assert.deepEqual(putTunnel.body.config.ingress, [
      { hostname: 'ha.example.com', service: 'http://homeassistant:8123' },
      { hostname: 'app1.example.com', service: 'http://local-test-server:13010' },
      { service: 'http_status:404' },
    ]);

    const postDns = cfCalls.find((c) => c.method === 'POST' && c.url.includes('/dns_records'));
    assert.ok(postDns);
    assert.deepEqual(postDns.body, {
      type: 'CNAME',
      name: 'app1.example.com',
      content: 'tunn12345678.cfargotunnel.com',
      proxied: true,
    });

    // 4. Complete Delete: drops Postgres DB + role, removes Cloudflare tunnel route + DNS CNAME, deletes workspace & secrets
    const delRes = await fetch(`${baseUrl}/api/servers/app1?dropDb=1&removeCloudflare=1`, { method: 'DELETE' });
    assert.equal(delRes.status, 200);
    const delData = await delRes.json();
    assert.equal(delData.deleted, 'app1');
    assert.deepEqual(delData.cleanup.postgres, { droppedDb: 'app_1_dev', droppedRole: 'app_1' });
    assert.deepEqual(delData.cleanup.cloudflare, { removedDomains: ['app1.example.com'], deletedDns: ['app1.example.com'] });
    assert.ok(psqlCalls.some((c) => c.sql.includes('pg_terminate_backend')));
    assert.ok(psqlCalls.some((c) => c.sql.includes('DROP DATABASE IF EXISTS "app_1_dev"')));
    assert.ok(psqlCalls.some((c) => c.sql.includes('DROP ROLE IF EXISTS "app_1"')));
    const delDns = cfCalls.find((c) => c.method === 'DELETE' && c.url.includes('/dns_records/dns-rec-1'));
    assert.ok(delDns);
    const lastTunnelPut = [...cfCalls].reverse().find((c) => c.method === 'PUT' && c.url.includes('/cfd_tunnel/'));
    assert.deepEqual(lastTunnelPut.body.config.ingress, [
      { hostname: 'ha.example.com', service: 'http://homeassistant:8123' },
      { service: 'http_status:404' },
    ]);
    assert.deepEqual(app.secrets.getServerSecrets('app1'), {});
  } finally {
    await app.supervisor.stopAll();
    app.server.closeAllConnections?.();
    await new Promise((r) => app.server.close(r));
    try { fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('private Git auth: GitHub PAT, GitLab user:token, and ephemeral SSH deploy key cleanup', () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-server-git-'));
  try {
    // 1. GitHub PAT -> x-access-token:<pat>
    const gh = prepareGitAuth({}, 'https://github.com/org/private.git', 'github_pat_abc123', dataDir);
    assert.equal(gh.env.GIT_CONFIG_COUNT, '1');
    assert.equal(gh.env.GIT_CONFIG_KEY_0, 'http.extraheader');
    assert.equal(
      gh.env.GIT_CONFIG_VALUE_0,
      `AUTHORIZATION: basic ${Buffer.from('x-access-token:github_pat_abc123').toString('base64')}`,
    );
    gh.cleanup();

    // 2. GitLab / Bitbucket user:token -> preserved verbatim
    const gl = prepareGitAuth({}, 'https://gitlab.com/org/private.git', 'oauth2:glpat-xyz', dataDir);
    assert.equal(
      gl.env.GIT_CONFIG_VALUE_0,
      `AUTHORIZATION: basic ${Buffer.from('oauth2:glpat-xyz').toString('base64')}`,
    );
    gl.cleanup();

    // 3. SSH deploy key -> creates 0600 temp key, sets GIT_SSH_COMMAND, deletes on cleanup
    const fakeKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nTESTKEYDATA\n-----END OPENSSH PRIVATE KEY-----';
    const ssh = prepareGitAuth({}, 'git@github.com:org/private.git', fakeKey, dataDir);
    assert.ok(ssh.env.GIT_SSH_COMMAND.includes('-o IdentitiesOnly=yes'));
    const match = ssh.env.GIT_SSH_COMMAND.match(/-i "([^"]+)"/);
    assert.ok(match && fs.existsSync(match[1]));
    ssh.cleanup();
    assert.equal(fs.existsSync(match[1]), false);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
