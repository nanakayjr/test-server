import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError, resolveSafeSubdir, serverWorkspace } from './config.mjs';
import { getProcessTelemetry } from './telemetry.mjs';

const STATIC_SERVER_SCRIPT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  'static-server.mjs',
);

const BACKOFF_MS = [2000, 5000, 15000, 30000];
const CRASH_WINDOW_MS = 2 * 60 * 1000;
const MAX_CRASHES_IN_WINDOW = 5;

function resolveAppUserIds(appUser) {
  if (!appUser || process.platform !== 'linux' || !process.getuid || process.getuid() !== 0) {
    return null;
  }
  try {
    const uid = Number(execFileSync('id', ['-u', appUser], { encoding: 'utf8' }).trim());
    const gid = Number(execFileSync('id', ['-g', appUser], { encoding: 'utf8' }).trim());
    if (Number.isInteger(uid) && Number.isInteger(gid)) return { uid, gid };
  } catch {}
  return null;
}

function httpHealthProbe(port, healthPath, timeoutMs) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: healthPath || '/healthz', timeout: timeoutMs },
      (res) => {
        res.resume();
        resolve({ ok: res.statusCode >= 200 && res.statusCode < 400, statusCode: res.statusCode });
      },
    );
    req.on('error', (err) => resolve({ ok: false, error: err.message }));
    req.on('timeout', () => {
      req.destroy();
      resolve({ ok: false, error: 'timeout' });
    });
  });
}

const SHELL_META = /[|&;<>()$`\\"'\n*?]/;

function parseCommand(commandStr) {
  if (SHELL_META.test(commandStr)) {
    return { cmd: commandStr, args: [], shell: true };
  }
  const parts = commandStr.trim().split(/\s+/);
  return { cmd: parts[0], args: parts.slice(1), shell: false };
}

function killProcessTree(child, signal) {
  const pid = child?.pid;
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      return;
    } catch {
      try { child.kill(signal); } catch {}
      return;
    }
  }
  try {
    process.kill(-pid, signal);
  } catch {
    try { child.kill(signal); } catch {}
  }
}

export class ProcessSupervisor {
  constructor(config, store, logs) {
    this.config = config;
    this.store = store;
    this.logs = logs;
    this.states = new Map();
    this.appUserIds = resolveAppUserIds(config.appUser);
  }

  #getOrInitState(serverId) {
    let st = this.states.get(serverId);
    if (!st) {
      st = {
        status: 'STOPPED',
        pid: null,
        child: null,
        startedAt: null,
        lastExitCode: null,
        lastHealth: null,
        crashTimestamps: [],
        retryTimer: null,
        healthTimer: null,
        initialHealthTimer: null,
        stopping: false,
      };
      this.states.set(serverId, st);
    }
    return st;
  }

  getRuntimeState(serverId) {
    const st = this.#getOrInitState(serverId);
    const telemetry = st.pid ? getProcessTelemetry(st.pid) : null;
    return {
      status: st.status,
      pid: st.pid,
      startedAt: st.startedAt,
      uptimeSec: st.startedAt ? Math.floor((Date.now() - st.startedAt) / 1000) : 0,
      lastExitCode: st.lastExitCode,
      lastHealth: st.lastHealth,
      telemetry,
    };
  }

  getRunningCount() {
    let count = 0;
    for (const st of this.states.values()) {
      if (st.status === 'RUNNING' || st.status === 'STARTING' || st.status === 'UNHEALTHY') {
        count++;
      }
    }
    return count;
  }

  async startAllAutoStart() {
    for (const server of this.store.listRaw()) {
      if (server.autoStart) {
        try {
          await this.start(server.id);
        } catch (err) {
          this.logs.append(server.id, 'stderr', `Auto-start failed: ${err.message}`);
        }
      }
    }
  }

  async start(serverId, { isRetry = false } = {}) {
    const server = this.store.getRaw(serverId);
    const st = this.#getOrInitState(serverId);
    if (st.child) return this.getRuntimeState(serverId);

    // Reject if another currently configured server claims this port
    for (const other of this.store.listRaw()) {
      if (other.id !== serverId && other.port === server.port) {
        throw new HttpError(409, `Port ${server.port} conflicts with server "${other.id}".`);
      }
    }

    const { root, repoDir } = serverWorkspace(this.config, serverId);
    fs.mkdirSync(repoDir, { recursive: true });
    const cwd = resolveSafeSubdir(repoDir, server.workingDir);

    if (this.appUserIds) {
      try {
        if (fs.statSync(repoDir).uid !== this.appUserIds.uid) {
          execFileSync('chown', ['-R', `${this.appUserIds.uid}:${this.appUserIds.gid}`, root]);
        }
      } catch {}
    }

    const env = { ...process.env, ...this.store.getRuntimeEnv(server) };
    if (server.runtime === 'node' && server.memoryLimitMb) {
      const flag = `--max-old-space-size=${server.memoryLimitMb}`;
      env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${flag}` : flag;
    }

    let cmd;
    let args;
    let shell = false;
    if (server.runtime === 'static' && !server.startCmd) {
      cmd = process.execPath;
      args = [STATIC_SERVER_SCRIPT];
      env.STATIC_ROOT = cwd;
      env.HEALTH_PATH = server.healthPath || '/healthz';
      if (server.apiProxyTarget) env.API_PROXY_TARGET = server.apiProxyTarget;
    } else {
      if (!server.startCmd) {
        throw new HttpError(400, `Server "${serverId}" has no startCmd configured.`);
      }
      ({ cmd, args, shell } = parseCommand(server.startCmd));
    }

    if (st.retryTimer) {
      clearTimeout(st.retryTimer);
      st.retryTimer = null;
    }
    if (!isRetry) st.crashTimestamps = [];

    st.stopping = false;
    st.status = 'STARTING';
    st.startedAt = Date.now();
    st.lastExitCode = null;
    st.lastHealth = null;

    const spawnOpts = {
      cwd,
      env,
      shell,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    };
    if (this.appUserIds) {
      spawnOpts.uid = this.appUserIds.uid;
      spawnOpts.gid = this.appUserIds.gid;
    }

    const child = spawn(cmd, args, spawnOpts);
    st.child = child;
    st.pid = child.pid || null;

    child.stdout.on('data', (d) => this.logs.append(serverId, 'stdout', d.toString()));
    child.stderr.on('data', (d) => this.logs.append(serverId, 'stderr', d.toString()));

    child.on('error', (err) => {
      this.logs.append(serverId, 'stderr', `Process spawn error: ${err.message}`);
    });

    child.on('exit', (code, signal) => {
      if (st.initialHealthTimer) {
        clearTimeout(st.initialHealthTimer);
        st.initialHealthTimer = null;
      }
      if (st.healthTimer) {
        clearInterval(st.healthTimer);
        st.healthTimer = null;
      }
      st.child = null;
      st.pid = null;
      st.startedAt = null;
      st.lastExitCode = code ?? signal ?? null;

      if (st.stopping) {
        st.status = 'STOPPED';
        st.stopping = false;
        return;
      }

      const now = Date.now();
      st.crashTimestamps = st.crashTimestamps.filter((t) => now - t <= CRASH_WINDOW_MS);
      st.crashTimestamps.push(now);

      if (st.crashTimestamps.length >= MAX_CRASHES_IN_WINDOW) {
        st.status = 'CRASHED';
        this.logs.append(
          serverId,
          'stderr',
          `Crash loop detected (${MAX_CRASHES_IN_WINDOW} failures in 2m). Auto-restart paused.`,
        );
        return;
      }

      const delay = BACKOFF_MS[Math.min(st.crashTimestamps.length - 1, BACKOFF_MS.length - 1)];
      st.status = 'CRASHED';
      this.logs.append(serverId, 'stderr', `Exited (${st.lastExitCode}). Restarting in ${delay / 1000}s...`);
      st.retryTimer = setTimeout(() => {
        st.retryTimer = null;
        this.start(serverId, { isRetry: true }).catch((err) => {
          this.logs.append(serverId, 'stderr', `Restart failed: ${err.message}`);
        });
      }, delay);
    });

    this.#startHealthLoop(serverId, server, st);
    return this.getRuntimeState(serverId);
  }

  #startHealthLoop(serverId, server, st) {
    const check = async () => {
      if (!st.child || st.stopping) return;
      const res = await httpHealthProbe(server.port, server.healthPath, this.config.healthTimeoutMs);
      if (!st.child || st.stopping) return;
      st.lastHealth = { ...res, checkedAt: new Date().toISOString() };
      if (res.ok) {
        st.status = 'RUNNING';
      } else if (st.status === 'RUNNING') {
        st.status = 'UNHEALTHY';
      }
    };
    st.initialHealthTimer = setTimeout(check, 250);
    st.healthTimer = setInterval(check, this.config.healthIntervalMs);
  }

  async stop(serverId) {
    const st = this.#getOrInitState(serverId);
    if (st.retryTimer) {
      clearTimeout(st.retryTimer);
      st.retryTimer = null;
    }
    if (st.initialHealthTimer) {
      clearTimeout(st.initialHealthTimer);
      st.initialHealthTimer = null;
    }
    if (st.healthTimer) {
      clearInterval(st.healthTimer);
      st.healthTimer = null;
    }
    if (!st.child) {
      st.status = 'STOPPED';
      return this.getRuntimeState(serverId);
    }

    st.stopping = true;
    const child = st.child;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      child.once('exit', done);
      killProcessTree(child, 'SIGTERM');
      const killTimer = setTimeout(() => {
        killProcessTree(child, 'SIGKILL');
        done();
      }, 5000);
    });
    st.status = 'STOPPED';
    return this.getRuntimeState(serverId);
  }

  async restart(serverId) {
    await this.stop(serverId);
    return this.start(serverId);
  }

  async remove(serverId) {
    await this.stop(serverId);
    this.states.delete(serverId);
  }

  async stopAll() {
    const ids = [...this.states.keys()];
    await Promise.all(ids.map((id) => this.stop(id)));
  }
}
