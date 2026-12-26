import { execFile, execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { HttpError, resolveSafeSubdir, serverWorkspace } from './config.mjs';

const execFileAsync = promisify(execFile);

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

function chownIfRoot(ids, targetPath) {
  if (!ids) return;
  try {
    execFileSync('chown', ['-R', `${ids.uid}:${ids.gid}`, targetPath]);
  } catch {}
}

function runExec(cmd, args, { cwd, env, log, shell = false, ids = null }) {
  return new Promise((resolve, reject) => {
    const opts = { cwd, env, shell, stdio: ['ignore', 'pipe', 'pipe'] };
    if (ids) {
      opts.uid = ids.uid;
      opts.gid = ids.gid;
    }
    const child = spawn(cmd, args, opts);
    child.stdout.on('data', (d) => log('build', d.toString()));
    child.stderr.on('data', (d) => log('build', d.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Command failed with exit code ${code}`));
    });
  });
}

export function prepareGitAuth(baseEnv, repoUrl, deployToken, dataDir, ids = null) {
  const env = { ...baseEnv, GIT_TERMINAL_PROMPT: '0' };
  let cleanup = () => {};
  const token = String(deployToken || '').trim();
  if (!token) return { env, cleanup };

  if (token.startsWith('-----BEGIN ') && (repoUrl.startsWith('ssh://') || repoUrl.startsWith('git@'))) {
    const sshDir = path.join(dataDir, 'apps');
    const keyFile = path.join(sshDir, `.git-key-${crypto.randomBytes(8).toString('hex')}`);
    const knownHosts = path.join(sshDir, 'known_hosts');
    fs.mkdirSync(sshDir, { recursive: true });
    fs.writeFileSync(keyFile, token.endsWith('\n') ? token : `${token}\n`, { mode: 0o600 });
    try { fs.chmodSync(keyFile, 0o600); } catch {}
    chownIfRoot(ids, keyFile);
    if (fs.existsSync(knownHosts)) chownIfRoot(ids, knownHosts);
    env.GIT_SSH_COMMAND = `ssh -i "${keyFile}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile="${knownHosts}"`;
    cleanup = () => {
      try { fs.rmSync(keyFile, { force: true }); } catch {}
    };
    return { env, cleanup };
  }

  if (repoUrl.startsWith('https://') || repoUrl.startsWith('http://')) {
    const creds = token.includes(':') ? token : `x-access-token:${token}`;
    const basic = Buffer.from(creds, 'utf8').toString('base64');
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.extraheader';
    env.GIT_CONFIG_VALUE_0 = `AUTHORIZATION: basic ${basic}`;
  }
  return { env, cleanup };
}

function assertSafeArchivePath(entryPath) {
  const normalized = entryPath.replace(/\\/g, '/');
  if (!normalized) return;
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
    throw new HttpError(400, `Archive contains unsafe absolute path: "${entryPath}".`);
  }
  const segments = normalized.split('/');
  if (segments.includes('..')) {
    throw new HttpError(400, `Archive contains path traversal entry: "${entryPath}".`);
  }
}

async function validateArchiveEntries(archivePath, isZip) {
  const execOpts = { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, timeout: 30000 };
  try {
    if (isZip && process.platform !== 'win32') {
      const { stdout: listing } = await execFileAsync('unzip', ['-Z', '-l', archivePath], execOpts);
      for (const line of listing.split('\n')) {
        const m = line.match(/^([l\-drwxstST]{10})\s+.*\s+(\S+)$/);
        if (m) {
          if (m[1].startsWith('l')) {
            throw new HttpError(400, `Archive contains disallowed symlink: "${m[2]}".`);
          }
          assertSafeArchivePath(m[2]);
        }
      }
      const { stdout: names } = await execFileAsync('unzip', ['-Z1', archivePath], execOpts);
      for (const name of names.split(/\r?\n/)) {
        if (name.trim()) assertSafeArchivePath(name.trim());
      }
      return;
    }

    const { stdout: listing } = await execFileAsync('tar', ['-tvf', archivePath], execOpts);
    for (const line of listing.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const typeChar = trimmed[0];
      if (typeChar === 'l' || typeChar === 'h' || typeChar === 'b' || typeChar === 'c' || typeChar === 'p') {
        throw new HttpError(400, 'Archive contains disallowed symlink or special file entry.');
      }
    }
    const { stdout: names } = await execFileAsync('tar', ['-tf', archivePath], execOpts);
    for (const name of names.split(/\r?\n/)) {
      if (name.trim()) assertSafeArchivePath(name.trim());
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    const msg = (err.stderr || err.message || 'Invalid archive').toString().trim();
    throw new HttpError(400, `Archive inspection failed: ${msg}`);
  }
}

export async function deploySource(config, store, logs, server) {
  const { root, repoDir } = serverWorkspace(config, server.id);
  fs.mkdirSync(root, { recursive: true });
  const ids = resolveAppUserIds(config.appUser);
  chownIfRoot(ids, root);
  const log = (stream, msg) => logs.append(server.id, stream, msg);

  if (server.source.type === 'git') {
    const token = store.getDeployToken(server.id);
    const repoUrl = server.source.repoUrl;
    const branch = server.source.branch || 'main';
    const { env, cleanup } = prepareGitAuth(process.env, repoUrl, token, config.dataDir, ids);

    try {
      if (fs.existsSync(path.join(repoDir, '.git'))) {
        log('build', `Pulling branch ${branch}...`);
        await runExec('git', ['remote', 'set-url', 'origin', '--', repoUrl], { cwd: repoDir, env, log, ids });
        await runExec('git', ['fetch', '--depth', '1', 'origin', '--', branch], { cwd: repoDir, env, log, ids });
        await runExec('git', ['reset', '--hard', `origin/${branch}`], { cwd: repoDir, env, log, ids });
      } else {
        fs.rmSync(repoDir, { recursive: true, force: true });
        log('build', `Cloning ${repoUrl} (${branch})...`);
        await runExec('git', ['clone', '--depth', '1', '--branch', branch, '--', repoUrl, repoDir], {
          cwd: root,
          env,
          log,
          ids,
        });
      }
      log('build', 'Git deploy complete.');
    } finally {
      cleanup();
    }
    return;
  }

  if (server.source.type === 'share') {
    const shareSrc = path.join(config.shareDir, server.id);
    if (!fs.existsSync(shareSrc)) {
      throw new HttpError(404, `Share folder not found: ${shareSrc}`);
    }
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.cpSync(shareSrc, repoDir, { recursive: true, dereference: false });
    chownIfRoot(ids, repoDir);
    log('build', `Synced workspace from ${shareSrc}.`);
    return;
  }

  throw new HttpError(400, 'Archive source requires uploading a .zip or .tar.gz file via /upload.');
}

export async function extractArchiveFile(config, logs, server, archivePath, filename) {
  const { root, repoDir } = serverWorkspace(config, server.id);
  fs.mkdirSync(root, { recursive: true });
  const ids = resolveAppUserIds(config.appUser);
  const lower = String(filename || '').toLowerCase();
  const isTarGz = lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
  const isZip = lower.endsWith('.zip');
  if (!isTarGz && !isZip) {
    throw new HttpError(400, 'Only .zip, .tar.gz, and .tgz archives are supported.');
  }
  const stat = fs.existsSync(archivePath) ? fs.statSync(archivePath) : null;
  if (!stat || stat.size === 0) {
    throw new HttpError(400, 'Uploaded archive is empty.');
  }

  const log = (stream, msg) => logs.append(server.id, stream, msg);
  try {
    log('build', `Validating ${filename} (${(stat.size / (1024 * 1024)).toFixed(2)} MB)...`);
    await validateArchiveEntries(archivePath, isZip);
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.mkdirSync(repoDir, { recursive: true });
    chownIfRoot(ids, root);

    if (isZip && process.platform !== 'win32') {
      await runExec('unzip', ['-q', '-o', archivePath, '-d', repoDir], { cwd: root, env: process.env, log, ids });
    } else {
      await runExec('tar', ['-xf', archivePath, '-C', repoDir], { cwd: root, env: process.env, log, ids });
    }

    const entries = fs.readdirSync(repoDir).filter((n) => n !== '__MACOSX');
    if (entries.length === 1) {
      const onlyPath = path.join(repoDir, entries[0]);
      if (fs.lstatSync(onlyPath).isDirectory()) {
        const tmpUnwrap = path.join(root, `.unwrap-${crypto.randomBytes(4).toString('hex')}`);
        fs.renameSync(onlyPath, tmpUnwrap);
        fs.rmSync(repoDir, { recursive: true, force: true });
        fs.renameSync(tmpUnwrap, repoDir);
        chownIfRoot(ids, repoDir);
        log('build', `Unwrapped top-level folder "${entries[0]}/" into workspace root.`);
      }
    }
    const countFiles = (dir) => {
      let n = 0;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) n += countFiles(path.join(dir, entry.name));
        else n++;
      }
      return n;
    };
    const fileCount = countFiles(repoDir);
    log('build', `Extracted ${filename} (${fileCount} files) into workspace.`);
    return { fileCount, bytes: stat.size };
  } finally {
    fs.rmSync(archivePath, { force: true });
  }
}

export async function runBuildSteps(config, store, logs, server) {
  const { root, repoDir } = serverWorkspace(config, server.id);
  if (!fs.existsSync(repoDir)) {
    throw new HttpError(400, 'Workspace repo/ does not exist yet. Deploy or upload code first.');
  }
  const ids = resolveAppUserIds(config.appUser);
  chownIfRoot(ids, root);
  const cwd = resolveSafeSubdir(repoDir, server.workingDir);
  const env = { ...process.env, ...store.getRuntimeEnv(server) };
  const log = (stream, msg) => logs.append(server.id, stream, msg);

  if (server.installCmd) {
    log('build', `$ ${server.installCmd}`);
    await runExec(server.installCmd, [], { cwd, env, log, shell: true, ids });
  }
  if (server.buildCmd) {
    log('build', `$ ${server.buildCmd}`);
    await runExec(server.buildCmd, [], { cwd, env, log, shell: true, ids });
  }
  log('build', 'Build finished.');
}
