import fs from 'node:fs';
import path from 'node:path';
import { serverWorkspace } from './config.mjs';

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_ROTATIONS = 3;
const RING_CAPACITY = 500;

export function scrubSecrets(text, secretValues) {
  let out = text;
  for (const val of secretValues) {
    if (val && out.includes(val)) {
      out = out.split(val).join('[REDACTED]');
    }
  }
  return out;
}

function rotateIfNeeded(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (stat.size < MAX_FILE_BYTES) return;
  } catch {
    return;
  }
  for (let i = MAX_ROTATIONS; i >= 1; i--) {
    const src = i === 1 ? filePath : `${filePath}.${i - 1}`;
    const dst = `${filePath}.${i}`;
    if (fs.existsSync(src)) {
      if (i === MAX_ROTATIONS) fs.rmSync(dst, { force: true });
      fs.renameSync(src, dst);
    }
  }
}

export class LogManager {
  constructor(config, secrets) {
    this.config = config;
    this.secrets = secrets;
    this.buffers = new Map();
    this.listeners = new Map();
  }

  append(serverId, stream, rawChunk) {
    const secretVals = this.secrets.getScrubValues(serverId);
    const text = scrubSecrets(String(rawChunk), secretVals);
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (lines.length === 0) return;

    const { logsDir } = serverWorkspace(this.config, serverId);
    fs.mkdirSync(logsDir, { recursive: true });
    const logFile = path.join(logsDir, stream === 'stderr' ? 'stderr.log' : 'stdout.log');
    rotateIfNeeded(logFile);

    let buf = this.buffers.get(serverId);
    if (!buf) {
      buf = [];
      this.buffers.set(serverId, buf);
    }

    const subs = this.listeners.get(serverId);
    const diskLines = [];
    for (const line of lines) {
      const entry = { ts: new Date().toISOString(), stream, text: line };
      buf.push(entry);
      if (buf.length > RING_CAPACITY) buf.shift();
      diskLines.push(`[${entry.ts}] [${stream}] ${line}\n`);
      if (subs) {
        for (const fn of subs) fn(entry);
      }
    }
    fs.appendFileSync(logFile, diskLines.join(''));
  }

  getLines(serverId, stream = 'all') {
    const buf = this.buffers.get(serverId) || [];
    if (stream === 'all') return [...buf];
    return buf.filter((e) => e.stream === stream);
  }

  clear(serverId) {
    this.buffers.set(serverId, []);
    const { logsDir } = serverWorkspace(this.config, serverId);
    for (const name of ['stdout.log', 'stderr.log']) {
      const p = path.join(logsDir, name);
      if (fs.existsSync(p)) fs.writeFileSync(p, '');
    }
  }

  deleteServer(serverId) {
    this.buffers.delete(serverId);
    this.listeners.delete(serverId);
  }

  subscribe(serverId, fn) {
    let subs = this.listeners.get(serverId);
    if (!subs) {
      subs = new Set();
      this.listeners.set(serverId, subs);
    }
    subs.add(fn);
    return () => subs.delete(fn);
  }
}
