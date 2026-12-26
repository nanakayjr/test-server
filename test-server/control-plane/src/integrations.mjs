import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DOMAIN_REGEX, HttpError } from './config.mjs';
import { SECRET_MASK } from './secrets.mjs';

const SECRET_BUCKET = '__integrations__';
const PG_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const PG_HOST_RE = /^[a-zA-Z0-9._-]+$/;
const CF_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const RESERVED_DBS = new Set(['homeassistant', 'postgres', 'template0', 'template1']);
const CF_API = 'https://api.cloudflare.com/client/v4';

function defaultExecPsql({ host, port, adminUser, adminPassword, sql }) {
  return new Promise((resolve, reject) => {
    const args = ['-h', host, '-p', String(port), '-U', adminUser, '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-tAq', '-c', sql];
    const env = { ...process.env, PGPASSWORD: adminPassword, PGCONNECT_TIMEOUT: '5' };
    execFile('psql', args, { env, timeout: 15000 }, (err, stdout, stderr) => {
      if (err) {
        const msg = err.code === 'ENOENT'
          ? 'psql client not found in container — rebuild the Test Server add-on.'
          : (stderr || err.message || '').trim();
        reject(new HttpError(422, `PostgreSQL error: ${msg}`));
        return;
      }
      resolve(stdout.trim());
    });
  });
}

export function generateAdditionalHostsYaml(servers, addonHostname) {
  const lines = ['additional_hosts:'];
  let count = 0;
  for (const s of servers) {
    for (const domain of s.domains || []) {
      lines.push(`  - hostname: ${domain}`);
      lines.push(`    service: http://${addonHostname}:${s.port}`);
      count++;
    }
  }
  return count > 0 ? lines.join('\n') : '# Add domains to a server to generate Cloudflared additional_hosts YAML.';
}

export class IntegrationsManager {
  constructor(config, secrets, store, { execPsql = defaultExecPsql, fetchFn = fetch } = {}) {
    this.config = config;
    this.secrets = secrets;
    this.store = store;
    this.execPsql = execPsql;
    this.fetchFn = fetchFn;
    this.file = path.join(config.dataDir, 'integrations.json');
    this.settings = this.#load();
  }

  #load() {
    const defaults = {
      postgres: { host: '', port: 5432, adminUser: 'postgres' },
      cloudflare: { accountId: '', tunnelId: '', zoneId: '' },
    };
    if (!fs.existsSync(this.file)) return defaults;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        postgres: { ...defaults.postgres, ...(parsed.postgres || {}) },
        cloudflare: { ...defaults.cloudflare, ...(parsed.cloudflare || {}) },
      };
    } catch {
      return defaults;
    }
  }

  #save() {
    fs.mkdirSync(this.config.dataDir, { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2));
    fs.renameSync(tmp, this.file);
  }

  getPublicSettings() {
    const sec = this.secrets.getServerSecrets(SECRET_BUCKET);
    return {
      postgres: {
        ...this.settings.postgres,
        adminPassword: sec.pgAdminPassword ? SECRET_MASK : '',
        configured: Boolean(this.settings.postgres.host && sec.pgAdminPassword),
      },
      cloudflare: {
        ...this.settings.cloudflare,
        apiToken: sec.cfApiToken ? SECRET_MASK : '',
        configured: Boolean(this.settings.cloudflare.accountId && this.settings.cloudflare.tunnelId && sec.cfApiToken),
      },
      additionalHostsYaml: generateAdditionalHostsYaml(this.store.listRaw(), this.config.addonHostname),
    };
  }

  updateSettings(input) {
    if (!input || typeof input !== 'object') {
      throw new HttpError(400, 'Settings body must be a JSON object.');
    }
    const prevSec = this.secrets.getServerSecrets(SECRET_BUCKET);
    const nextSec = {
      pgAdminPassword: prevSec.pgAdminPassword ? SECRET_MASK : '',
      cfApiToken: prevSec.cfApiToken ? SECRET_MASK : '',
    };

    if (input.postgres && typeof input.postgres === 'object') {
      const host = String(input.postgres.host ?? this.settings.postgres.host).trim();
      if (host && !PG_HOST_RE.test(host)) {
        throw new HttpError(400, 'Invalid PostgreSQL hostname.');
      }
      const port = Number(input.postgres.port ?? this.settings.postgres.port ?? 5432);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new HttpError(400, 'Invalid PostgreSQL port.');
      }
      const adminUser = String(input.postgres.adminUser ?? this.settings.postgres.adminUser ?? 'postgres').trim();
      if (adminUser && !PG_IDENT_RE.test(adminUser)) {
        throw new HttpError(400, 'Invalid PostgreSQL admin username.');
      }
      this.settings.postgres = { host, port, adminUser: adminUser || 'postgres' };
      if ('adminPassword' in input.postgres) {
        nextSec.pgAdminPassword = String(input.postgres.adminPassword ?? '');
      }
    }

    if (input.cloudflare && typeof input.cloudflare === 'object') {
      const accountId = String(input.cloudflare.accountId ?? this.settings.cloudflare.accountId).trim();
      const tunnelId = String(input.cloudflare.tunnelId ?? this.settings.cloudflare.tunnelId).trim();
      const zoneId = String(input.cloudflare.zoneId ?? this.settings.cloudflare.zoneId).trim();
      for (const [label, val] of [['accountId', accountId], ['tunnelId', tunnelId], ['zoneId', zoneId]]) {
        if (val && !CF_ID_RE.test(val)) {
          throw new HttpError(400, `Invalid Cloudflare ${label}.`);
        }
      }
      this.settings.cloudflare = { accountId, tunnelId, zoneId };
      if ('apiToken' in input.cloudflare) {
        nextSec.cfApiToken = String(input.cloudflare.apiToken ?? '');
      }
    }

    this.secrets.setServerSecrets(SECRET_BUCKET, nextSec);
    this.#save();
    return this.getPublicSettings();
  }

  async provisionPostgresDb(serverId, { dbName, roleName } = {}) {
    const server = this.store.getRaw(serverId);
    const pg = this.settings.postgres;
    const sec = this.secrets.getServerSecrets(SECRET_BUCKET);
    if (!pg.host || !sec.pgAdminPassword) {
      throw new HttpError(400, 'Configure PostgreSQL Hostname and Admin Password in Settings first.');
    }

    const db = String(dbName || server.dbName || '').trim().toLowerCase();
    if (!PG_IDENT_RE.test(db)) {
      throw new HttpError(400, 'Database name must start with a lowercase letter and contain only a-z, 0-9, and _.');
    }
    if (RESERVED_DBS.has(db)) {
      throw new HttpError(400, `Database name "${db}" is reserved and cannot be provisioned.`);
    }

    const role = String(roleName || db.replace(/_dev$/, '') || db).trim().toLowerCase();
    if (!PG_IDENT_RE.test(role) || RESERVED_DBS.has(role)) {
      throw new HttpError(400, `Invalid or reserved PostgreSQL role name "${role}".`);
    }

    const password = crypto.randomBytes(24).toString('hex');
    const conn = { host: pg.host, port: pg.port || 5432, adminUser: pg.adminUser || 'postgres', adminPassword: sec.pgAdminPassword };

    const roleExists = await this.execPsql({ ...conn, sql: `SELECT 1 FROM pg_roles WHERE rolname = '${role}';` });
    if (roleExists === '1') {
      await this.execPsql({ ...conn, sql: `ALTER ROLE "${role}" WITH LOGIN PASSWORD '${password}';` });
    } else {
      await this.execPsql({ ...conn, sql: `CREATE ROLE "${role}" WITH LOGIN PASSWORD '${password}';` });
    }

    const dbExists = await this.execPsql({ ...conn, sql: `SELECT 1 FROM pg_database WHERE datname = '${db}';` });
    if (dbExists === '1') {
      await this.execPsql({ ...conn, sql: `ALTER DATABASE "${db}" OWNER TO "${role}";` });
    } else {
      await this.execPsql({ ...conn, sql: `CREATE DATABASE "${db}" OWNER "${role}";` });
    }

    const databaseUrl = `postgres://${role}:${password}@${conn.host}:${conn.port}/${db}`;
    const pub = this.store.getPublic(serverId);
    const nextEnv = { ...pub.env, DATABASE_URL: databaseUrl };
    const nextSecretKeys = [...new Set([...(pub.secretKeys || []), 'DATABASE_URL'])];
    const updatedServer = this.store.update(serverId, { dbName: db, dbRole: role, env: nextEnv, secretKeys: nextSecretKeys });

    return { ok: true, dbName: db, roleName: role, server: updatedServer };
  }

  async dropPostgresDbAndRole(server) {
    const db = String(server.dbName || '').trim().toLowerCase();
    if (!db) return { skipped: true, reason: 'No database configured on server.' };
    const pg = this.settings.postgres;
    const sec = this.secrets.getServerSecrets(SECRET_BUCKET);
    if (!pg.host || !sec.pgAdminPassword) {
      throw new HttpError(400, 'PostgreSQL admin credentials are not configured in Settings.');
    }
    if (!PG_IDENT_RE.test(db) || RESERVED_DBS.has(db)) {
      throw new HttpError(400, `Database "${db}" is invalid or reserved and cannot be dropped.`);
    }
    const role = String(server.dbRole || db.replace(/_dev$/, '') || db).trim().toLowerCase();
    const adminUser = (pg.adminUser || 'postgres').toLowerCase();
    const canDropRole = PG_IDENT_RE.test(role) && !RESERVED_DBS.has(role) && role !== adminUser;

    const conn = { host: pg.host, port: pg.port || 5432, adminUser: pg.adminUser || 'postgres', adminPassword: sec.pgAdminPassword };
    await this.execPsql({
      ...conn,
      sql: `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${db}' AND pid <> pg_backend_pid();`,
    });
    await this.execPsql({ ...conn, sql: `DROP DATABASE IF EXISTS "${db}";` });
    if (canDropRole) {
      await this.execPsql({ ...conn, sql: `DROP ROLE IF EXISTS "${role}";` });
    }
    return { droppedDb: db, droppedRole: canDropRole ? role : null };
  }

  async #cfRequest(apiToken, method, endpoint, body) {
    const res = await this.fetchFn(`${CF_API}${endpoint}`, {
      method,
      headers: {
        authorization: `Bearer ${apiToken}`,
        'content-type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      const msg = data.errors?.map((e) => e.message).join('; ') || `Cloudflare HTTP ${res.status}`;
      throw new HttpError(422, `Cloudflare API error: ${msg}`);
    }
    return data.result;
  }

  async syncCloudflareDomains(serverId, rawDomains) {
    const server = this.store.getRaw(serverId);
    const domains = [...new Set((Array.isArray(rawDomains) ? rawDomains : []).map((d) => String(d).trim().toLowerCase()).filter(Boolean))];
    for (const d of domains) {
      if (!DOMAIN_REGEX.test(d)) {
        throw new HttpError(400, `Invalid domain "${d}".`);
      }
    }

    const prevDomains = new Set(server.domains || []);
    const updatedServer = this.store.update(serverId, { domains });
    const cf = this.settings.cloudflare;
    const sec = this.secrets.getServerSecrets(SECRET_BUCKET);

    if (!cf.accountId || !cf.tunnelId || !sec.cfApiToken) {
      return {
        ok: true,
        syncedToCloudflare: false,
        domains,
        server: updatedServer,
        additionalHostsYaml: generateAdditionalHostsYaml(this.store.listRaw(), this.config.addonHostname),
      };
    }

    const targetService = `http://${this.config.addonHostname}:${server.port}`;
    const current = await this.#cfRequest(
      sec.cfApiToken,
      'GET',
      `/accounts/${cf.accountId}/cfd_tunnel/${cf.tunnelId}/configurations`,
    );
    const existingConfig = current?.config || {};
    const existingIngress = Array.isArray(existingConfig.ingress) ? existingConfig.ingress : [];

    const catchAll = existingIngress.find((r) => !r.hostname) || { service: 'http_status:404' };
    const newSet = new Set(domains);
    const kept = existingIngress.filter(
      (r) => r.hostname && !prevDomains.has(r.hostname.toLowerCase()) && !newSet.has(r.hostname.toLowerCase()),
    );
    const added = domains.map((hostname) => ({ hostname, service: targetService }));
    const nextIngress = [...kept, ...added, catchAll];

    await this.#cfRequest(
      sec.cfApiToken,
      'PUT',
      `/accounts/${cf.accountId}/cfd_tunnel/${cf.tunnelId}/configurations`,
      { config: { ...existingConfig, ingress: nextIngress } },
    );

    const dnsResults = [];
    if (cf.zoneId) {
      const cnameTarget = `${cf.tunnelId}.cfargotunnel.com`;
      for (const hostname of domains) {
        const records = await this.#cfRequest(
          sec.cfApiToken,
          'GET',
          `/zones/${cf.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`,
        );
        const payload = { type: 'CNAME', name: hostname, content: cnameTarget, proxied: true };
        if (Array.isArray(records) && records.length > 0) {
          await this.#cfRequest(sec.cfApiToken, 'PUT', `/zones/${cf.zoneId}/dns_records/${records[0].id}`, payload);
          dnsResults.push({ hostname, action: 'updated' });
        } else {
          await this.#cfRequest(sec.cfApiToken, 'POST', `/zones/${cf.zoneId}/dns_records`, payload);
          dnsResults.push({ hostname, action: 'created' });
        }
      }
    }

    return {
      ok: true,
      syncedToCloudflare: true,
      domains,
      service: targetService,
      dnsResults,
      server: updatedServer,
    };
  }

  async removeCloudflareDomains(server) {
    const domains = (server.domains || []).map((d) => String(d).trim().toLowerCase()).filter(Boolean);
    if (domains.length === 0) return { skipped: true, reason: 'No domains configured on server.' };
    const cf = this.settings.cloudflare;
    const sec = this.secrets.getServerSecrets(SECRET_BUCKET);
    if (!cf.accountId || !cf.tunnelId || !sec.cfApiToken) {
      throw new HttpError(400, 'Cloudflare API credentials are not configured in Settings.');
    }

    const domainSet = new Set(domains);
    const current = await this.#cfRequest(
      sec.cfApiToken,
      'GET',
      `/accounts/${cf.accountId}/cfd_tunnel/${cf.tunnelId}/configurations`,
    );
    const existingConfig = current?.config || {};
    const existingIngress = Array.isArray(existingConfig.ingress) ? existingConfig.ingress : [];
    const catchAll = existingIngress.find((r) => !r.hostname) || { service: 'http_status:404' };
    const kept = existingIngress.filter((r) => r.hostname && !domainSet.has(r.hostname.toLowerCase()));
    await this.#cfRequest(
      sec.cfApiToken,
      'PUT',
      `/accounts/${cf.accountId}/cfd_tunnel/${cf.tunnelId}/configurations`,
      { config: { ...existingConfig, ingress: [...kept, catchAll] } },
    );

    const deletedDns = [];
    if (cf.zoneId) {
      const cnameTarget = `${cf.tunnelId}.cfargotunnel.com`;
      for (const hostname of domains) {
        const records = await this.#cfRequest(
          sec.cfApiToken,
          'GET',
          `/zones/${cf.zoneId}/dns_records?type=CNAME&name=${encodeURIComponent(hostname)}`,
        );
        for (const rec of Array.isArray(records) ? records : []) {
          if (String(rec.content || '').toLowerCase() === cnameTarget.toLowerCase()) {
            await this.#cfRequest(sec.cfApiToken, 'DELETE', `/zones/${cf.zoneId}/dns_records/${rec.id}`);
            deletedDns.push(hostname);
          }
        }
      }
    }
    return { removedDomains: domains, deletedDns };
  }
}
