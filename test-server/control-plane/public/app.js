const state = {
  view: 'dashboard',
  selectedId: null,
  system: { hostname: 'local-test-server', runningCount: 0, totalCount: 0 },
  integrations: { postgres: {}, cloudflare: {}, additionalHostsYaml: '' },
  servers: [],
  logSource: null,
  logFilter: 'all',
  logLines: [],
};

const $ = (sel, root = document) => root.querySelector(sel);

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function toast(msg, isError = false) {
  const el = $('#toast');
  el.textContent = msg;
  el.style.borderColor = isError ? 'var(--red)' : 'var(--accent)';
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), 3500);
}

async function api(path, opts = {}) {
  const res = await fetch(`./api${path}`, {
    headers: opts.body instanceof ArrayBuffer || opts.body instanceof Blob
      ? opts.headers
      : { 'content-type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function closeLogStream() {
  if (state.logSource) {
    state.logSource.close();
    state.logSource = null;
  }
}

async function refresh() {
  try {
    const [sys, list, integ] = await Promise.all([api('/system'), api('/servers'), api('/integrations')]);
    state.system = sys;
    state.servers = list.servers;
    state.integrations = integ;
    renderSystemBar();
    if (state.view === 'dashboard') renderDashboard();
    if (state.view === 'detail' && state.selectedId) {
      const s = state.servers.find((x) => x.id === state.selectedId);
      if (s) updateDetailHeader(s);
    }
  } catch (err) {
    toast(err.message, true);
  }
}

function renderSystemBar() {
  const s = state.system;
  $('#sys-hostname').textContent = s.hostname;
  $('#sys-running').textContent = `${s.runningCount} / ${s.totalCount}`;
  $('#sys-ram').textContent = s.totalMemMb ? `${s.usedMemMb} MB / ${s.totalMemMb} MB (${s.freeMemMb} MB free)` : '-';
  $('#sys-cpu').textContent = `${s.loadAvg1m ?? 0} (${s.cpuCount ?? '?'} cores)`;
}

async function setView(view, serverId = null) {
  closeLogStream();
  state.view = view;
  state.selectedId = serverId;
  $('#view-dashboard').classList.toggle('hidden', view !== 'dashboard');
  $('#view-detail').classList.toggle('hidden', view !== 'detail');
  $('#view-settings').classList.toggle('hidden', view !== 'settings');
  $('#view-docs').classList.toggle('hidden', view !== 'docs');
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'dashboard') renderDashboard();
  if (view === 'detail' && serverId) renderDetail(serverId);
  if (view === 'settings') {
    try { state.integrations = await api('/integrations'); } catch {}
    renderSettings();
  }
  if (view === 'docs') renderDocs();
}

function renderDashboard() {
  const root = $('#server-list');
  if (state.servers.length === 0) {
    root.innerHTML = `<div class="card"><h3>No test servers configured yet</h3>
      <p class="meta">Click <strong>+ New Server</strong> to add a Node.js, Python, Go/Binary, or Static SPA server.</p></div>`;
    return;
  }
  root.innerHTML = state.servers.map((s) => {
    const st = s.runtimeState || { status: 'STOPPED' };
    const tel = st.telemetry ? `${st.telemetry.rssMb} MB · ${st.telemetry.cpuPercent}% CPU` : 'Telemetry: Linux/HAOS';
    return `<article class="card">
      <div class="card-head">
        <div>
          <h3>${esc(s.name)}</h3>
          <div class="meta">${esc(s.id)} · ${esc(s.runtime)} · port ${s.port}${s.extraTcpPorts?.length ? ` (+${s.extraTcpPorts.join(',')})` : ''}</div>
        </div>
        <span class="badge ${esc(st.status)}">${esc(st.status)}</span>
      </div>
      <div class="url-box">
        <span>${esc(s.internalUrl)}</span>
        <button class="btn ghost" data-copy="${esc(s.internalUrl)}" type="button">Copy</button>
      </div>
      ${s.domains?.length ? `<div class="meta">Public: ${s.domains.map((d) => `<a href="https://${esc(d)}" target="_blank" rel="noopener" style="color:var(--accent)">https://${esc(d)}</a>`).join(' · ')}</div>` : ''}
      <div class="meta">${esc(tel)} ${st.uptimeSec ? `· up ${st.uptimeSec}s` : ''}</div>
      <div class="actions">
        <button class="btn" data-act="start" data-id="${esc(s.id)}" type="button">Start</button>
        <button class="btn" data-act="stop" data-id="${esc(s.id)}" type="button">Stop</button>
        <button class="btn" data-act="restart" data-id="${esc(s.id)}" type="button">Restart</button>
        ${s.source?.type !== 'archive' ? `<button class="btn" data-act="deploy" data-id="${esc(s.id)}" type="button">Pull &amp; Rebuild</button>` : ''}
        <button class="btn primary" data-open="${esc(s.id)}" type="button">Manage &amp; Logs</button>
      </div>
    </article>`;
  }).join('');
}

function updateDetailHeader(s) {
  const badge = $('#detail-badge');
  if (!badge) return;
  const st = s.runtimeState || { status: 'STOPPED' };
  badge.className = `badge ${st.status}`;
  badge.textContent = st.status;
  const meta = $('#detail-meta');
  if (meta) {
    const health = st.lastHealth ? (st.lastHealth.ok ? `Health OK (${st.lastHealth.statusCode})` : `Health fail (${st.lastHealth.error || st.lastHealth.statusCode})`) : 'No health probe yet';
    meta.textContent = `PID: ${st.pid || '-'} · Uptime: ${st.uptimeSec || 0}s · ${health}`;
  }
}

function renderDetail(id) {
  const s = state.servers.find((x) => x.id === id);
  if (!s) return setView('dashboard');
  const st = s.runtimeState || { status: 'STOPPED' };
  const secretSet = new Set(s.secretKeys || []);
  const envRows = Object.entries(s.env || {}).map(([k, v]) => ({ key: k, val: v, secret: secretSet.has(k) }));
  if (envRows.length === 0) envRows.push({ key: '', val: '', secret: false });

  $('#view-detail').innerHTML = `
    <div style="margin-bottom:12px;">
      <button class="btn" id="btn-back" type="button">&larr; Back to Servers</button>
    </div>
    <div class="detail-section">
      <div class="card-head">
        <div>
          <h2 style="margin:0">${esc(s.name)} <span class="meta">(${esc(s.id)})</span></h2>
          <div class="meta" id="detail-meta">PID: ${st.pid || '-'} · Uptime: ${st.uptimeSec || 0}s</div>
        </div>
        <span class="badge ${esc(st.status)}" id="detail-badge">${esc(st.status)}</span>
      </div>
      <div class="url-box" style="margin:12px 0">
        <span>Cloudflared Internal Service URL: <strong>${esc(s.internalUrl)}</strong></span>
        <button class="btn ghost" data-copy="${esc(s.internalUrl)}" type="button">Copy</button>
      </div>
      <div class="actions">
        <button class="btn" data-act="start" data-id="${esc(s.id)}" type="button">Start</button>
        <button class="btn" data-act="stop" data-id="${esc(s.id)}" type="button">Stop</button>
        <button class="btn" data-act="restart" data-id="${esc(s.id)}" type="button">Restart</button>
        ${s.source?.type !== 'archive' ? `<button class="btn" data-act="deploy" data-id="${esc(s.id)}" type="button">Pull &amp; Rebuild</button>` : ''}
        <button class="btn" data-act="build" data-id="${esc(s.id)}" type="button">Run Build</button>
        <button class="btn danger" data-act="delete" data-id="${esc(s.id)}" type="button">Delete Server</button>
      </div>
    </div>

    <div class="detail-section">
      <h3>Database &amp; Domains (1-Click Provisioning)</h3>
      <div class="form-grid">
        <label>PostgreSQL Database Name
          <input id="prov-db-name" value="${esc(s.dbName || '')}" placeholder="app_1_dev" />
        </label>
        <label>Role Name (optional, defaults from DB)
          <input id="prov-role-name" placeholder="app_1" />
        </label>
      </div>
      <div class="actions" style="margin:8px 0 14px">
        <button class="btn primary" id="btn-provision-db" type="button">Provision Postgres DB &amp; Set DATABASE_URL</button>
        <span class="meta">${s.env?.DATABASE_URL ? 'DATABASE_URL is set (encrypted).' : 'Configure Postgres once in the Settings tab.'}</span>
      </div>
      <div class="form-grid">
        <label class="full">Public Domains / Subdomains (comma-separated)
          <input id="prov-domains" value="${esc((s.domains || []).join(', '))}" placeholder="app-test.yourdomain.site, api-test.yourdomain.site" />
        </label>
      </div>
      <div class="actions" style="margin-top:8px">
        <button class="btn primary" id="btn-sync-domains" type="button">${state.integrations.cloudflare?.configured ? 'Sync Routes &amp; DNS to Cloudflare' : 'Save Domains &amp; Generate YAML'}</button>
        ${s.domains?.length ? s.domains.map((d) => `<a class="btn" href="https://${esc(d)}" target="_blank" rel="noopener">Open https://${esc(d)}</a>`).join('') : ''}
      </div>
    </div>

    <div class="detail-section">
      <h3>Live Logs</h3>
      <div class="actions" style="margin-bottom:8px">
        <button class="btn" data-log-filter="all" type="button">All</button>
        <button class="btn" data-log-filter="stdout" type="button">stdout</button>
        <button class="btn" data-log-filter="stderr" type="button">stderr</button>
        <button class="btn" data-log-filter="build" type="button">build</button>
        <button class="btn" id="btn-clear-logs" type="button">Clear</button>
        <a class="btn" href="./api/servers/${encodeURIComponent(s.id)}/logs?download=1" download>Download</a>
      </div>
      <div id="log-box" class="log-box"></div>
    </div>

    <div class="detail-section">
      <h3>Upload Archive (.zip / .tar.gz)</h3>
      <div class="actions">
        <input type="file" id="archive-file" accept=".zip,.tar.gz,.tgz" />
        <button class="btn primary" id="btn-upload-archive" type="button">Upload &amp; Extract</button>
      </div>
      <progress id="upload-progress" class="upload-bar hidden" max="100" value="0"></progress>
      <div id="upload-status" class="meta" style="margin-top:8px"></div>
    </div>

    <div id="form-edit-server" class="detail-section">
      <h3>Configuration &amp; Environment</h3>
      <div class="form-grid">
        <label>Name <input name="name" autocomplete="off" data-lpignore="true" value="${esc(s.name)}" required /></label>
        <label>Runtime
          <select name="runtime">
            ${['node', 'python', 'binary', 'static'].map((r) => `<option value="${r}" ${s.runtime === r ? 'selected' : ''}>${r}</option>`).join('')}
          </select>
        </label>
        <label>Source Type
          <select name="sourceType">
            ${['git', 'archive', 'share'].map((t) => `<option value="${t}" ${s.source?.type === t ? 'selected' : ''}>${t}</option>`).join('')}
          </select>
        </label>
        <label>Git Branch <input name="branch" autocomplete="off" value="${esc(s.source?.branch || 'main')}" /></label>
        <label class="full">Git Repo URL (HTTPS or SSH) <input name="repoUrl" autocomplete="off" value="${esc(s.source?.repoUrl || '')}" /></label>
        <label class="full">Private Git Token (PAT / user:token) or SSH Private Key (masked if set)
          <textarea name="deployToken" rows="2" autocomplete="off" spellcheck="false" data-lpignore="true" placeholder="Leave as ******** to keep existing token/key">${esc(s.source?.deployToken || '')}</textarea>
        </label>
        <label>HTTP Port <input name="port" type="number" value="${s.port}" required /></label>
        <label>Extra TCP Ports (comma-separated) <input name="extraTcpPorts" autocomplete="off" value="${esc((s.extraTcpPorts || []).join(','))}" /></label>
        <label>Working Dir <input name="workingDir" autocomplete="off" value="${esc(s.workingDir || '.')}" /></label>
        <label>Health Path <input name="healthPath" autocomplete="off" value="${esc(s.healthPath || '/healthz')}" /></label>
        <label class="full">Install Command <input name="installCmd" autocomplete="off" value="${esc(s.installCmd || '')}" /></label>
        <label class="full">Build Command <input name="buildCmd" autocomplete="off" value="${esc(s.buildCmd || '')}" /></label>
        <label class="full">Start Command <input name="startCmd" autocomplete="off" value="${esc(s.startCmd || '')}" /></label>
        <label>Static API Proxy Target <input name="apiProxyTarget" autocomplete="off" value="${esc(s.apiProxyTarget || '')}" placeholder="http://127.0.0.1:3001" /></label>
        <label>Memory Limit (MB) <input name="memoryLimitMb" type="number" value="${s.memoryLimitMb ?? ''}" /></label>
        <label class="check"><input name="autoStart" type="checkbox" ${s.autoStart ? 'checked' : ''} /> Auto-start on boot</label>
      </div>

      <h4 style="margin:16px 0 8px">Environment Variables</h4>
      <div id="env-rows">
        ${envRows.map((r) => envRowHtml(r.key, r.val, r.secret)).join('')}
      </div>
      <div class="actions" style="margin-top:8px">
        <button class="btn" id="btn-add-env" type="button">+ Add Variable</button>
        <button class="btn primary" id="btn-save-server" type="button">Save Configuration</button>
      </div>
    </div>
  `;

  $('#btn-back').onclick = () => setView('dashboard');
  $('#btn-provision-db').onclick = async () => {
    const dbName = $('#prov-db-name').value.trim();
    const roleName = $('#prov-role-name').value.trim();
    if (!dbName) return toast('Enter a database name first.', true);
    try {
      const res = await api(`/servers/${encodeURIComponent(id)}/provision-db`, {
        method: 'POST',
        body: JSON.stringify({ dbName, roleName }),
      });
      toast(`Provisioned DB "${res.dbName}" (role "${res.roleName}") and saved encrypted DATABASE_URL.`);
      await refresh();
      renderDetail(id);
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('#btn-sync-domains').onclick = async () => {
    const raw = $('#prov-domains').value.trim();
    const domains = raw ? raw.split(',').map((d) => d.trim()).filter(Boolean) : [];
    try {
      const res = await api(`/servers/${encodeURIComponent(id)}/sync-domains`, {
        method: 'POST',
        body: JSON.stringify({ domains }),
      });
      toast(
        res.syncedToCloudflare
          ? `Synced ${domains.length} domain(s) to Cloudflare Tunnel.`
          : 'Domains saved. Copy additional_hosts YAML from the Settings tab.',
      );
      await refresh();
      renderDetail(id);
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('#btn-add-env').onclick = () => $('#env-rows').insertAdjacentHTML('beforeend', envRowHtml('', '', false));
  $('#btn-clear-logs').onclick = async () => {
    await api(`/servers/${encodeURIComponent(id)}/logs`, { method: 'DELETE' });
    state.logLines = [];
    renderLogs();
  };
  $('#btn-upload-archive').onclick = async () => {
    const file = $('#archive-file').files[0];
    if (!file) return toast('Select a .zip or .tar.gz file first.', true);
    const btn = $('#btn-upload-archive');
    const bar = $('#upload-progress');
    const statusEl = $('#upload-status');
    const mb = (n) => (n / (1024 * 1024)).toFixed(2);
    btn.disabled = true;
    bar.classList.remove('hidden');
    bar.value = 0;
    statusEl.className = 'meta';
    statusEl.textContent = `Uploading ${file.name} (0%)...`;
    try {
      const result = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('POST', `./api/servers/${encodeURIComponent(id)}/upload?filename=${encodeURIComponent(file.name)}`);
        xhr.timeout = 180000;
        xhr.setRequestHeader('content-type', 'application/octet-stream');
        xhr.upload.onprogress = (ev) => {
          if (ev.lengthComputable) {
            const pct = Math.round((ev.loaded / ev.total) * 100);
            bar.value = pct;
            statusEl.textContent = pct < 100
              ? `Uploading ${file.name} — ${pct}% (${mb(ev.loaded)} / ${mb(ev.total)} MB)...`
              : `Extracting ${file.name} on server...`;
          }
        };
        xhr.onload = () => {
          let data = {};
          try { data = JSON.parse(xhr.responseText || '{}'); } catch {}
          if (xhr.status >= 200 && xhr.status < 300) resolve(data);
          else {
            const hint = xhr.status === 413 ? ' (File too large for HA Ingress — exclude node_modules or use /share/test-server/<id>)' : '';
            reject(new Error(`${data.error || `HTTP ${xhr.status}`}${hint}`));
          }
        };
        xhr.ontimeout = () => reject(new Error('Upload timed out after 3 minutes. Exclude .venv/node_modules or use /share/test-server/<id>.'));
        xhr.onerror = () => reject(new Error('Network error during upload.'));
        xhr.send(file);
      });
      bar.value = 100;
      const doneMsg = `✓ Complete: ${file.name} extracted (${mb(result.bytes || file.size)} MB, ${result.fileCount ?? '?'} files) at ${new Date().toLocaleTimeString()}`;
      statusEl.className = 'status-ok';
      statusEl.textContent = doneMsg;
      toast(doneMsg);
      await refresh();
    } catch (err) {
      statusEl.className = 'status-err';
      statusEl.textContent = `✗ Upload failed: ${err.message}`;
      toast(err.message, true);
    } finally {
      btn.disabled = false;
    }
  };
  $('#btn-save-server').onclick = async () => {
    const root = $('#form-edit-server');
    const val = (name) => root.querySelector(`[name="${name}"]`)?.value ?? '';
    const env = {};
    const secretKeys = [];
    document.querySelectorAll('#env-rows .env-row').forEach((row) => {
      const k = row.querySelector('.env-k').value.trim();
      const v = row.querySelector('.env-v').value;
      const isSec = row.querySelector('.env-s').checked;
      if (k) {
        env[k] = v;
        if (isSec) secretKeys.push(k);
      }
    });
    const extraRaw = String(val('extraTcpPorts')).trim();
    const extraTcpPorts = extraRaw ? extraRaw.split(',').map((x) => Number(x.trim())).filter(Boolean) : [];
    const payload = {
      name: val('name'),
      runtime: val('runtime'),
      source: {
        type: val('sourceType'),
        repoUrl: val('repoUrl'),
        branch: val('branch'),
        deployToken: val('deployToken'),
      },
      port: Number(val('port')),
      extraTcpPorts,
      workingDir: val('workingDir'),
      healthPath: val('healthPath'),
      installCmd: val('installCmd'),
      buildCmd: val('buildCmd'),
      startCmd: val('startCmd'),
      apiProxyTarget: val('apiProxyTarget'),
      memoryLimitMb: val('memoryLimitMb') ? Number(val('memoryLimitMb')) : null,
      autoStart: root.querySelector('[name="autoStart"]')?.checked ?? false,
      env,
      secretKeys,
    };
    try {
      await api(`/servers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
      toast('Configuration saved.');
      await refresh();
      renderDetail(id);
    } catch (err) {
      toast(err.message, true);
    }
  };

  startLogStream(id);
}

function envRowHtml(k, v, secret) {
  return `<div class="env-row">
    <input class="env-k" autocomplete="off" placeholder="KEY" value="${esc(k)}" />
    <input class="env-v" autocomplete="off" placeholder="VALUE" value="${esc(v)}" />
    <label style="display:flex;align-items:center;gap:4px;font-size:.8rem">
      <input class="env-s" type="checkbox" ${secret ? 'checked' : ''} /> Secret
    </label>
    <button type="button" class="btn ghost" data-remove-env>Remove</button>
  </div>`;
}

let logRenderPending = false;
function scheduleLogRender() {
  if (logRenderPending) return;
  logRenderPending = true;
  requestAnimationFrame(() => {
    logRenderPending = false;
    renderLogs();
  });
}

function startLogStream(id) {
  closeLogStream();
  state.logLines = [];
  state.logFilter = 'all';
  const es = new EventSource(`./api/servers/${encodeURIComponent(id)}/logs/stream`);
  state.logSource = es;
  es.onmessage = (ev) => {
    const entry = JSON.parse(ev.data);
    state.logLines.push(entry);
    if (state.logLines.length > 500) state.logLines.shift();
    scheduleLogRender();
  };
}

function renderLogs() {
  const box = $('#log-box');
  if (!box) return;
  const filtered = state.logFilter === 'all'
    ? state.logLines
    : state.logLines.filter((l) => l.stream === state.logFilter);
  box.innerHTML = filtered.map((l) =>
    `<div class="log-${esc(l.stream)}">[${esc(l.ts.slice(11, 19))}] [${esc(l.stream)}] ${esc(l.text)}</div>`
  ).join('');
  box.scrollTop = box.scrollHeight;
}

function renderSettings() {
  const pg = state.integrations.postgres || {};
  const cf = state.integrations.cloudflare || {};
  $('#view-settings').innerHTML = `
    <div id="integrations-panel" class="detail-section">
      <h2>Integration Settings (One-Time Setup)</h2>
      <p class="meta">Credentials are encrypted at rest in <code>/data/secrets.enc</code> and masked once saved.</p>

      <h3>PostgreSQL Admin Connection</h3>
      <div class="form-grid">
        <label>Postgres Add-on Hostname
          <input id="pg-db-host" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" value="${esc(pg.host || '')}" placeholder="db21ed7f-postgres-latest" />
        </label>
        <label>Port
          <input id="pg-db-port" type="number" autocomplete="off" value="${pg.port || 5432}" />
        </label>
        <label>Admin Role
          <input id="pg-db-role" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" value="${esc(pg.adminUser || 'postgres')}" />
        </label>
        <label>Postgres Admin Key
          <textarea id="pg-db-key" rows="1" class="single-line-input" autocomplete="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" placeholder="homeassistant">${esc(pg.adminPassword || '')}</textarea>
        </label>
      </div>

      <h3 style="margin-top:20px">Cloudflare Tunnel API (Optional — for Automatic Subdomain Routing)</h3>
      <p class="meta">Create a scoped Cloudflare API Token with <strong>Account → Cloudflare Tunnel: Edit</strong> and <strong>Zone → DNS: Edit</strong>.</p>
      <div class="form-grid">
        <label>Cloudflare Account ID
          <input id="cf-acct" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" value="${esc(cf.accountId || '')}" placeholder="32-char account ID" />
        </label>
        <label>Cloudflare Tunnel ID
          <input id="cf-tunn" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" value="${esc(cf.tunnelId || '')}" placeholder="UUID of your HAOS tunnel" />
        </label>
        <label>Cloudflare Zone ID (optional, auto-creates DNS CNAMEs)
          <input id="cf-zone" type="text" autocomplete="off" data-lpignore="true" data-1p-ignore="true" value="${esc(cf.zoneId || '')}" placeholder="32-char zone ID for your domain" />
        </label>
        <label>Cloudflare API Token
          <textarea id="cf-key" rows="1" class="single-line-input" autocomplete="off" spellcheck="false" data-lpignore="true" data-1p-ignore="true" placeholder="Scoped API token">${esc(cf.apiToken || '')}</textarea>
        </label>
      </div>

      <div class="actions" style="margin-top:14px">
        <button class="btn primary" id="btn-save-integrations" type="button">Save Integration Settings</button>
      </div>
    </div>

    <div class="detail-section docs">
      <h3>Fallback: Cloudflared <code>additional_hosts</code> YAML</h3>
      <p class="meta">If you prefer local Cloudflared configuration without a Cloudflare API token, paste this into your Cloudflared add-on:</p>
      <pre id="yaml-fallback">${esc(state.integrations.additionalHostsYaml || '')}</pre>
      <button class="btn" data-copy="${esc(state.integrations.additionalHostsYaml || '')}" type="button">Copy YAML</button>
    </div>
  `;

  for (const el of [$('#pg-db-key'), $('#cf-key')]) {
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  }

  $('#btn-save-integrations').onclick = async () => {
    try {
      await api('/integrations', {
        method: 'PUT',
        body: JSON.stringify({
          postgres: {
            host: $('#pg-db-host').value.trim(),
            port: Number($('#pg-db-port').value || 5432),
            adminUser: $('#pg-db-role').value.trim(),
            adminPassword: $('#pg-db-key').value.trim(),
          },
          cloudflare: {
            accountId: $('#cf-acct').value.trim(),
            tunnelId: $('#cf-tunn').value.trim(),
            zoneId: $('#cf-zone').value.trim(),
            apiToken: $('#cf-key').value.trim(),
          },
        }),
      });
      toast('Integration settings saved.');
      await refresh();
      renderSettings();
    } catch (err) {
      toast(err.message, true);
    }
  };
}

function renderDocs() {
  const host = esc(state.system.hostname || 'local-test-server');
  $('#view-docs').innerHTML = `
    <div class="detail-section">
      <h2>Test Server Guide</h2>
      <p class="meta">Detected Test Server internal hostname: <strong>${host}</strong></p>

      <h3>1. One-Time Setup (Settings Tab)</h3>
      <ol>
        <li>Open <strong>Settings (Postgres &amp; Cloudflare)</strong>.</li>
        <li>Enter your PostgreSQL add-on <strong>Hostname</strong> (from its Info tab) and <code>POSTGRES_PASSWORD</code>.</li>
        <li>Optionally enter your Cloudflare <strong>Account ID</strong>, <strong>Tunnel ID</strong>, <strong>Zone ID</strong>, and scoped <strong>API Token</strong> (<code>Cloudflare Tunnel: Edit</code> + <code>DNS: Edit</code>).</li>
        <li>Click <strong>Save Integration Settings</strong> (encrypted at rest in <code>/data/secrets.enc</code>).</li>
      </ol>
      <p class="meta">Version tip: Prefer a pinned PostgreSQL major version (e.g. v15) or turn Auto-update off on <code>Postgres latest</code>. Reserved DBs (<code>homeassistant</code>, <code>postgres</code>) are protected.</p>

      <h3>2. Adding &amp; Deploying a Server</h3>
      <ol>
        <li>Click <strong>+ New Server</strong> and enter your repo, commands, optional <strong>Auto-Provision Postgres DB</strong> name (e.g. <code>app_1_dev</code>), and optional <strong>Domains / Subdomains</strong>.</li>
        <li>Open <strong>Manage &amp; Logs</strong> → click <strong>Pull &amp; Rebuild</strong> → wait for <code>Build finished.</code> → click <strong>Start</strong>.</li>
      </ol>

      <h3>3. Private Git Repositories</h3>
      <ul>
        <li><strong>GitHub (Fine-Grained PAT):</strong> Scope to the target repo with <strong>Contents: Read-only</strong> and paste <code>github_pat_...</code> into <strong>Private Git Token / SSH Key</strong>.</li>
        <li><strong>GitLab / Bitbucket / Gitea (HTTPS):</strong> Paste <code>oauth2:&lt;token&gt;</code> or <code>&lt;user&gt;:&lt;app_password&gt;</code>.</li>
        <li><strong>SSH Deploy Key:</strong> Use <code>git@github.com:&lt;owner&gt;/&lt;repo&gt;.git</code> and paste the full private key (<code>-----BEGIN OPENSSH PRIVATE KEY-----</code>). Never written to <code>.git/config</code>.</li>
      </ul>

      <h3>4. Internal Service URLs &amp; Multi-Server Example</h3>
      <p>Cloudflared reaches each server at <code>http://${host}:&lt;port&gt;</code> (auto-synced when Cloudflare API is configured, or copyable as <code>additional_hosts:</code> YAML in <strong>Settings</strong>). Never expose port <code>8099</code>.</p>
      <table>
        <thead><tr><th>Server</th><th>Runtime</th><th>Port</th><th>PostgreSQL DB</th><th>Cloudflared Service URL</th></tr></thead>
        <tbody>
          <tr><td>app_1 Pilot</td><td>Node.js 22</td><td>3001 (+ TCP 7001)</td><td>app_1_dev</td><td><code>http://${host}:3001</code></td></tr>
          <tr><td>Billing Sandbox</td><td>Python 3.12</td><td>3002</td><td>billing_dev</td><td><code>http://${host}:3002</code></td></tr>
          <tr><td>Marketing Preview</td><td>Static SPA</td><td>3003</td><td><em>(none)</em></td><td><code>http://${host}:3003</code></td></tr>
        </tbody>
      </table>
    </div>
  `;
}

// Global delegated click handlers
document.addEventListener('click', async (e) => {
  const tab = e.target.closest('.tab');
  if (tab) return setView(tab.dataset.view);

  const copyBtn = e.target.closest('[data-copy]');
  if (copyBtn) {
    await navigator.clipboard?.writeText(copyBtn.dataset.copy).catch(() => {});
    return toast(`Copied ${copyBtn.dataset.copy}`);
  }

  const openBtn = e.target.closest('[data-open]');
  if (openBtn) return setView('detail', openBtn.dataset.open);

  const filterBtn = e.target.closest('[data-log-filter]');
  if (filterBtn) {
    state.logFilter = filterBtn.dataset.logFilter;
    return renderLogs();
  }

  const removeEnvBtn = e.target.closest('[data-remove-env]');
  if (removeEnvBtn) {
    removeEnvBtn.closest('.env-row')?.remove();
    return;
  }

  const actBtn = e.target.closest('[data-act]');
  if (actBtn) {
    const { act, id } = actBtn.dataset;
    try {
      if (act === 'delete') {
        openDeleteModal(id);
        return;
      } else {
        await api(`/servers/${encodeURIComponent(id)}/${act}`, { method: 'POST' });
        toast(`${act} succeeded for ${id}`);
      }
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  }
});

// Delete modal handlers
const deleteModal = $('#modal-delete');
let pendingDeleteId = null;
function openDeleteModal(id) {
  const s = state.servers.find((x) => x.id === id);
  if (!s) return;
  pendingDeleteId = id;
  $('#delete-modal-title').textContent = `Delete "${s.name}" (${id})`;
  const dbCb = $('#del-opt-db');
  const cfCb = $('#del-opt-cf');
  const shareCb = $('#del-opt-share');
  const hasDb = Boolean(s.dbName && state.integrations.postgres?.configured);
  const hasCf = Boolean(s.domains?.length && state.integrations.cloudflare?.configured);
  dbCb.checked = false;
  dbCb.disabled = !hasDb;
  $('#del-opt-db-label').textContent = s.dbName
    ? `Drop PostgreSQL DB "${s.dbName}" & role "${s.dbRole || s.dbName.replace(/_dev$/, '')}"${hasDb ? '' : ' (configure Postgres in Settings first)'}`
    : 'Drop PostgreSQL database & role (none provisioned on this server)';
  cfCb.checked = false;
  cfCb.disabled = !hasCf;
  $('#del-opt-cf-label').textContent = s.domains?.length
    ? `Remove Cloudflare Tunnel routes & DNS CNAMEs (${s.domains.join(', ')})${hasCf ? '' : ' (configure Cloudflare in Settings first)'}`
    : 'Remove Cloudflare Tunnel routes & DNS CNAMEs (no domains configured)';
  shareCb.checked = false;
  $('#del-opt-share-label').textContent = `Delete HA Share folder (/share/test-server/${id})`;
  deleteModal.showModal();
}
$('#btn-close-delete').onclick = () => deleteModal.close();
$('#btn-select-complete-delete').onclick = () => {
  for (const el of [$('#del-opt-db'), $('#del-opt-cf'), $('#del-opt-share')]) {
    if (!el.disabled) el.checked = true;
  }
};
$('#btn-confirm-delete').onclick = async () => {
  if (!pendingDeleteId) return;
  const id = pendingDeleteId;
  const params = new URLSearchParams();
  if ($('#del-opt-db').checked) params.set('dropDb', '1');
  if ($('#del-opt-cf').checked) params.set('removeCloudflare', '1');
  if ($('#del-opt-share').checked) params.set('cleanShare', '1');
  const btn = $('#btn-confirm-delete');
  btn.disabled = true;
  btn.textContent = 'Deleting...';
  try {
    const qs = params.toString();
    await api(`/servers/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`, { method: 'DELETE' });
    deleteModal.close();
    toast(`Deleted ${id}${qs ? ' (complete cleanup)' : ''}`);
    setView('dashboard');
    await refresh();
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Delete Permanently';
  }
};

// Create modal handlers
const modal = $('#modal-new');
$('#btn-new-server').onclick = () => modal.showModal();
$('#btn-close-modal').onclick = () => modal.close();
$('#form-new-server').onsubmit = async (e) => {
  e.preventDefault();
  const fd = new FormData(e.target);
  const payload = {
    id: fd.get('id'),
    name: fd.get('name'),
    runtime: fd.get('runtime'),
    source: {
      type: fd.get('sourceType'),
      repoUrl: fd.get('repoUrl'),
      branch: fd.get('branch') || 'main',
      deployToken: fd.get('deployToken') || '',
    },
    port: fd.get('port') ? Number(fd.get('port')) : undefined,
    workingDir: fd.get('workingDir') || '.',
    healthPath: fd.get('healthPath') || '/healthz',
    installCmd: fd.get('installCmd') || '',
    buildCmd: fd.get('buildCmd') || '',
    startCmd: fd.get('startCmd') || '',
    memoryLimitMb: fd.get('memoryLimitMb') ? Number(fd.get('memoryLimitMb')) : null,
    autoStart: fd.get('autoStart') === 'on',
  };
  const dbName = String(fd.get('dbName') || '').trim();
  const domainsRaw = String(fd.get('domains') || '').trim();
  const domains = domainsRaw ? domainsRaw.split(',').map((d) => d.trim()).filter(Boolean) : [];
  try {
    const created = await api('/servers', { method: 'POST', body: JSON.stringify(payload) });
    const notes = [`Created ${created.id} on port ${created.port}`];
    if (dbName) {
      try {
        await api(`/servers/${encodeURIComponent(created.id)}/provision-db`, {
          method: 'POST',
          body: JSON.stringify({ dbName }),
        });
        notes.push(`DB ${dbName} provisioned`);
      } catch (err) {
        notes.push(`DB skipped: ${err.message}`);
      }
    }
    if (domains.length > 0) {
      try {
        const res = await api(`/servers/${encodeURIComponent(created.id)}/sync-domains`, {
          method: 'POST',
          body: JSON.stringify({ domains }),
        });
        notes.push(res.syncedToCloudflare ? 'Cloudflare synced' : 'domains saved');
      } catch (err) {
        notes.push(`Domains skipped: ${err.message}`);
      }
    }
    modal.close();
    e.target.reset();
    toast(notes.join(' · '));
    await refresh();
  } catch (err) {
    toast(err.message, true);
  }
};

refresh();
setInterval(refresh, 5000);
