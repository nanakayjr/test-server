import fs from 'node:fs';
import path from 'node:path';
import { HttpError, validateServerInput } from './config.mjs';
import { SECRET_MASK } from './secrets.mjs';

export class ServerStore {
  constructor(config, secrets) {
    this.config = config;
    this.secrets = secrets;
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.mkdirSync(config.appsDir, { recursive: true });
    this.servers = this.#load();
  }

  #load() {
    if (!fs.existsSync(this.config.serversFile)) return [];
    const parsed = JSON.parse(fs.readFileSync(this.config.serversFile, 'utf8'));
    return Array.isArray(parsed.servers) ? parsed.servers : [];
  }

  #save() {
    const tmp = `${this.config.serversFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, servers: this.servers }, null, 2));
    fs.renameSync(tmp, this.config.serversFile);
  }

  list() {
    return this.servers.map((s) => this.toPublic(s));
  }

  listRaw() {
    return this.servers.map((s) => ({ ...s }));
  }

  getRaw(id) {
    const found = this.servers.find((s) => s.id === id);
    if (!found) throw new HttpError(404, `Server "${id}" not found.`);
    return found;
  }

  getPublic(id) {
    return this.toPublic(this.getRaw(id));
  }

  toPublic(server) {
    const secretSet = new Set(server.secretKeys || []);
    const storedSecrets = this.secrets.getServerSecrets(server.id);
    const env = { ...(server.env || {}) };
    for (const k of secretSet) {
      if (k in storedSecrets) env[k] = SECRET_MASK;
    }
    const source = { ...server.source };
    if (storedSecrets.__deployToken) {
      source.deployToken = SECRET_MASK;
    } else {
      delete source.deployToken;
    }
    return { ...server, env, source };
  }

  getRuntimeEnv(server) {
    const storedSecrets = this.secrets.getServerSecrets(server.id);
    const { __deployToken, ...secretEnv } = storedSecrets;
    return {
      ...(server.env || {}),
      ...secretEnv,
      PORT: String(server.port),
    };
  }

  getDeployToken(serverId) {
    return this.secrets.getServerSecrets(serverId).__deployToken || '';
  }

  #splitAndStoreSecrets(validated) {
    const secretSet = new Set(validated.secretKeys);
    const plainEnv = {};
    const secretMap = {};
    for (const [k, v] of Object.entries(validated.env)) {
      if (secretSet.has(k)) {
        secretMap[k] = v;
      } else {
        plainEnv[k] = v;
      }
    }
    if (validated.source.deployToken) {
      secretMap.__deployToken = validated.source.deployToken;
    }
    this.secrets.setServerSecrets(validated.id, secretMap);

    const storedSource = { ...validated.source };
    delete storedSource.deployToken;
    return { ...validated, env: plainEnv, source: storedSource };
  }

  create(input) {
    const validated = validateServerInput(input, this.servers, this.config.port, null);
    const record = this.#splitAndStoreSecrets(validated);
    this.servers.push(record);
    this.#save();
    return this.toPublic(record);
  }

  update(id, input) {
    const idx = this.servers.findIndex((s) => s.id === id);
    if (idx === -1) throw new HttpError(404, `Server "${id}" not found.`);
    const currentPublic = this.toPublic(this.servers[idx]);
    const merged = {
      ...currentPublic,
      ...input,
      source: input.source ? { ...currentPublic.source, ...input.source } : currentPublic.source,
      id,
    };
    const validated = validateServerInput(merged, this.servers, this.config.port, id);
    const record = this.#splitAndStoreSecrets(validated);
    this.servers[idx] = record;
    this.#save();
    return this.toPublic(record);
  }

  remove(id) {
    const idx = this.servers.findIndex((s) => s.id === id);
    if (idx === -1) throw new HttpError(404, `Server "${id}" not found.`);
    this.servers.splice(idx, 1);
    this.secrets.deleteServerSecrets(id);
    this.#save();
  }
}
