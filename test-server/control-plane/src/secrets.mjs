import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SECRET_MASK = '********';

export class SecretsStore {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.keyFile = path.join(dataDir, '.master.key');
    this.secretsFile = path.join(dataDir, 'secrets.enc');
    fs.mkdirSync(dataDir, { recursive: true });
    this.key = this.#loadOrCreateKey();
    this.data = this.#load();
  }

  #loadOrCreateKey() {
    if (fs.existsSync(this.keyFile)) {
      const buf = fs.readFileSync(this.keyFile);
      if (buf.length === 32) return buf;
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFile, key, { mode: 0o600 });
    try { fs.chmodSync(this.keyFile, 0o600); } catch {}
    return key;
  }

  #load() {
    if (!fs.existsSync(this.secretsFile)) return {};
    const raw = fs.readFileSync(this.secretsFile);
    if (raw.length < 28) return {};
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const ciphertext = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return JSON.parse(plain.toString('utf8'));
  }

  #save() {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const plain = Buffer.from(JSON.stringify(this.data), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const tmp = `${this.secretsFile}.tmp`;
    fs.writeFileSync(tmp, Buffer.concat([iv, tag, ciphertext]), { mode: 0o600 });
    fs.renameSync(tmp, this.secretsFile);
  }

  getServerSecrets(serverId) {
    return { ...(this.data[serverId] || {}) };
  }

  setServerSecrets(serverId, incomingMap) {
    const prev = this.data[serverId] || {};
    const next = {};
    for (const [k, v] of Object.entries(incomingMap)) {
      if (v === SECRET_MASK && k in prev) {
        next[k] = prev[k];
      } else if (v !== '' && v != null) {
        next[k] = String(v);
      }
    }
    if (Object.keys(next).length === 0) {
      delete this.data[serverId];
    } else {
      this.data[serverId] = next;
    }
    this.#save();
  }

  deleteServerSecrets(serverId) {
    if (serverId in this.data) {
      delete this.data[serverId];
      this.#save();
    }
  }

  getScrubValues(serverId) {
    const values = Object.values(this.data[serverId] || {});
    return values.filter((v) => typeof v === 'string' && v.length >= 3);
  }
}
