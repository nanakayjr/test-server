import os from 'node:os';
import path from 'node:path';

export const VALID_RUNTIMES = new Set(['node', 'python', 'binary', 'static']);
export const VALID_SOURCE_TYPES = new Set(['git', 'archive', 'share']);
export const ID_REGEX = /^[a-z0-9][a-z0-9-]{0,47}$/;
export const GIT_URL_REGEX = /^(https?:\/\/|ssh:\/\/|git@)[^\s]+$/;
export const GIT_BRANCH_REGEX = /^[a-zA-Z0-9._/-]{1,128}$/;
export const DOMAIN_REGEX = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;
export const DEFAULT_PORT_MIN = 3001;
export const DEFAULT_PORT_MAX = 3099;
const BLOCKED_PROXY_HOSTS = new Set(['supervisor', 'hassio', '172.30.32.2', '::ffff:172.30.32.2']);

export function loadConfig(env = process.env) {
  const dataDir = path.resolve(env.DATA_DIR || path.join(os.tmpdir(), 'test-server-data'));
  const shareDir = path.resolve(env.SHARE_DIR || path.join(dataDir, 'share'));
  return {
    port: Number(env.PORT || 8099),
    host: env.HOST || '0.0.0.0',
    dataDir,
    appsDir: path.join(dataDir, 'apps'),
    serversFile: path.join(dataDir, 'servers.json'),
    shareDir,
    ingressOnly: env.INGRESS_ONLY === '1' || env.INGRESS_ONLY === 'true',
    appUser: env.APP_USER || '',
    addonHostname: env.ADDON_HOSTNAME || env.HOSTNAME || os.hostname() || 'local-test-server',
    healthIntervalMs: Number(env.HEALTH_INTERVAL_MS || 5000),
    healthTimeoutMs: Number(env.HEALTH_TIMEOUT_MS || 2000),
  };
}

export class HttpError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function serverWorkspace(config, serverId) {
  if (!ID_REGEX.test(serverId)) {
    throw new HttpError(400, `Invalid server id "${serverId}". Use lowercase letters, digits, and hyphens.`);
  }
  const root = path.join(config.appsDir, serverId);
  return {
    root,
    repoDir: path.join(root, 'repo'),
    logsDir: path.join(root, 'logs'),
  };
}

export function resolveSafeSubdir(baseDir, relPath = '.') {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(resolvedBase, relPath || '.');
  if (resolvedTarget !== resolvedBase && !resolvedTarget.startsWith(resolvedBase + path.sep)) {
    throw new HttpError(400, `workingDir "${relPath}" escapes the server workspace.`);
  }
  return resolvedTarget;
}

function isValidPort(p) {
  return Number.isInteger(p) && p >= 1024 && p <= 65535;
}

export function collectUsedPorts(servers, excludeId = null) {
  const map = new Map();
  for (const s of servers) {
    if (s.id === excludeId) continue;
    map.set(s.port, s.id);
    for (const extra of s.extraTcpPorts || []) {
      map.set(extra, s.id);
    }
  }
  return map;
}

export function nextAvailablePort(servers) {
  const used = collectUsedPorts(servers);
  for (let p = DEFAULT_PORT_MIN; p <= DEFAULT_PORT_MAX; p++) {
    if (!used.has(p)) return p;
  }
  throw new HttpError(409, `No free ports left in ${DEFAULT_PORT_MIN}-${DEFAULT_PORT_MAX}.`);
}

export function validateServerInput(input, existingServers, controlPort, currentId = null) {
  if (!input || typeof input !== 'object') {
    throw new HttpError(400, 'Request body must be a JSON object.');
  }
  const id = currentId ?? String(input.id || '').trim().toLowerCase();
  if (!ID_REGEX.test(id)) {
    throw new HttpError(400, 'Server id must be 1-48 lowercase alphanumeric characters or hyphens.');
  }
  if (!currentId && existingServers.some((s) => s.id === id)) {
    throw new HttpError(409, `Server "${id}" already exists.`);
  }

  const name = String(input.name || id).trim();
  const runtime = String(input.runtime || 'node').trim();
  if (!VALID_RUNTIMES.has(runtime)) {
    throw new HttpError(400, `Unsupported runtime "${runtime}".`);
  }

  const source = input.source && typeof input.source === 'object' ? { ...input.source } : { type: 'archive' };
  source.type = String(source.type || 'archive').trim();
  if (!VALID_SOURCE_TYPES.has(source.type)) {
    throw new HttpError(400, `Unsupported source type "${source.type}".`);
  }
  if (source.type === 'git') {
    const repoUrl = String(source.repoUrl || '').trim();
    if (!repoUrl || !GIT_URL_REGEX.test(repoUrl)) {
      throw new HttpError(400, 'Git source requires a valid https://, http://, ssh://, or git@ repoUrl.');
    }
    const branch = String(source.branch || 'main').trim();
    if (!GIT_BRANCH_REGEX.test(branch) || branch.startsWith('-') || branch.includes('..')) {
      throw new HttpError(400, `Invalid Git branch name "${branch}".`);
    }
  }

  const apiProxyTarget = String(input.apiProxyTarget || '').trim();
  if (apiProxyTarget) {
    let parsedProxy;
    try {
      parsedProxy = new URL(apiProxyTarget);
    } catch {
      throw new HttpError(400, 'apiProxyTarget must be a valid http:// or https:// URL.');
    }
    if (parsedProxy.protocol !== 'http:' && parsedProxy.protocol !== 'https:') {
      throw new HttpError(400, 'apiProxyTarget must use http:// or https://.');
    }
    const host = parsedProxy.hostname.toLowerCase();
    const proxyPort = Number(parsedProxy.port || (parsedProxy.protocol === 'https:' ? 443 : 80));
    if (
      BLOCKED_PROXY_HOSTS.has(host) ||
      ((host === '127.0.0.1' || host === 'localhost' || host === '::1') && proxyPort === controlPort)
    ) {
      throw new HttpError(400, 'apiProxyTarget cannot point to the control plane or HA Supervisor.');
    }
  }

  const port = input.port != null && input.port !== ''
    ? Number(input.port)
    : nextAvailablePort(existingServers);
  if (!isValidPort(port) || port === controlPort) {
    throw new HttpError(400, `Port ${port} is invalid or reserved for the control plane.`);
  }

  const extraTcpPorts = Array.isArray(input.extraTcpPorts)
    ? input.extraTcpPorts.map(Number).filter((n) => !Number.isNaN(n))
    : [];
  const requestedPorts = [port, ...extraTcpPorts];
  const seenLocal = new Set();
  const used = collectUsedPorts(existingServers, currentId);

  for (const p of requestedPorts) {
    if (!isValidPort(p) || p === controlPort) {
      throw new HttpError(400, `Port ${p} is invalid or reserved.`);
    }
    if (seenLocal.has(p)) {
      throw new HttpError(400, `Duplicate port ${p} in server configuration.`);
    }
    seenLocal.add(p);
    if (used.has(p)) {
      throw new HttpError(409, `Port ${p} is already assigned to server "${used.get(p)}".`);
    }
  }

  const memoryLimitMb = input.memoryLimitMb != null && input.memoryLimitMb !== ''
    ? Number(input.memoryLimitMb)
    : null;
  if (memoryLimitMb !== null && (!Number.isFinite(memoryLimitMb) || memoryLimitMb < 64 || memoryLimitMb > 8192)) {
    throw new HttpError(400, 'memoryLimitMb must be between 64 and 8192.');
  }

  const healthPath = String(input.healthPath || '/healthz').trim();
  if (!healthPath.startsWith('/')) {
    throw new HttpError(400, 'healthPath must start with "/".');
  }

  const env = {};
  if (input.env && typeof input.env === 'object') {
    for (const [k, v] of Object.entries(input.env)) {
      if (k && typeof k === 'string') env[k.trim()] = String(v ?? '');
    }
  }
  const secretKeys = Array.isArray(input.secretKeys)
    ? [...new Set(input.secretKeys.map((k) => String(k).trim()).filter(Boolean))]
    : [];

  const domains = Array.isArray(input.domains)
    ? [...new Set(input.domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean))]
    : [];
  for (const d of domains) {
    if (!DOMAIN_REGEX.test(d)) {
      throw new HttpError(400, `Invalid domain name "${d}".`);
    }
  }
  const dbName = String(input.dbName || '').trim();
  const dbRole = String(input.dbRole || '').trim();

  return {
    id,
    name,
    runtime,
    source: {
      type: source.type,
      repoUrl: source.repoUrl ? String(source.repoUrl).trim() : '',
      branch: source.branch ? String(source.branch).trim() : 'main',
      deployToken: source.deployToken ? String(source.deployToken) : '',
    },
    workingDir: String(input.workingDir || '.').trim() || '.',
    installCmd: String(input.installCmd || '').trim(),
    buildCmd: String(input.buildCmd || '').trim(),
    startCmd: String(input.startCmd || '').trim(),
    apiProxyTarget,
    port,
    extraTcpPorts,
    healthPath,
    autoStart: Boolean(input.autoStart),
    memoryLimitMb,
    dbName,
    dbRole,
    domains,
    env,
    secretKeys,
  };
}
