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
    if (state.view === 'settings') renderSettings();
    if (state.view === 'docs') renderDocs();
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

function setView(view, serverId = null) {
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
  if (view === 'settings') renderSettings();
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
        <button class="btn" id="btn-upload-archive" type="button">Upload &amp; Extract</button>
      </div>
    </div>

    <form id="form-edit-server" class="detail-section" autocomplete="off">
      <h3>Configuration &amp; Environment</h3>
      <div class="form-grid">
        <label>Name <input name="name" value="${esc(s.name)}" required /></label>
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
        <label>Git Branch <input name="branch" value="${esc(s.source?.branch || 'main')}" /></label>
        <label class="full">Git Repo URL (HTTPS or SSH) <input name="repoUrl" value="${esc(s.source?.repoUrl || '')}" /></label>
        <label class="full">Private Git Token (PAT / user:token) or SSH Private Key (masked if set)
          <textarea name="deployToken" rows="2" placeholder="Leave as ******** to keep existing token/key">${esc(s.source?.deployToken || '')}</textarea>
        </label>
        <label>HTTP Port <input name="port" type="number" value="${s.port}" required /></label>
        <label>Extra TCP Ports (comma-separated) <input name="extraTcpPorts" value="${esc((s.extraTcpPorts || []).join(','))}" /></label>
        <label>Working Dir <input name="workingDir" value="${esc(s.workingDir || '.')}" /></label>
        <label>Health Path <input name="healthPath" value="${esc(s.healthPath || '/healthz')}" /></label>
        <label class="full">Install Command <input name="installCmd" value="${esc(s.installCmd || '')}" /></label>
        <label class="full">Build Command <input name="buildCmd" value="${esc(s.buildCmd || '')}" /></label>
        <label class="full">Start Command <input name="startCmd" value="${esc(s.startCmd || '')}" /></label>
        <label>Static API Proxy Target <input name="apiProxyTarget" value="${esc(s.apiProxyTarget || '')}" placeholder="http://127.0.0.1:3001" /></label>
        <label>Memory Limit (MB) <input name="memoryLimitMb" type="number" value="${s.memoryLimitMb ?? ''}" /></label>
        <label class="check"><input name="autoStart" type="checkbox" ${s.autoStart ? 'checked' : ''} /> Auto-start on boot</label>
      </div>

      <h4 style="margin:16px 0 8px">Environment Variables</h4>
      <div id="env-rows">
        ${envRows.map((r) => envRowHtml(r.key, r.val, r.secret)).join('')}
      </div>
      <div class="actions" style="margin-top:8px">
        <button class="btn" id="btn-add-env" type="button">+ Add Variable</button>
        <button class="btn primary" type="submit">Save Configuration</button>
      </div>
    </form>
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
    try {
      const buf = await file.arrayBuffer();
      await api(`/servers/${encodeURIComponent(id)}/upload?filename=${encodeURIComponent(file.name)}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: buf,
      });
      toast(`Uploaded and extracted ${file.name}`);
    } catch (err) {
      toast(err.message, true);
    }
  };
  $('#form-edit-server').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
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
    const extraRaw = String(fd.get('extraTcpPorts') || '').trim();
    const extraTcpPorts = extraRaw ? extraRaw.split(',').map((x) => Number(x.trim())).filter(Boolean) : [];
    const payload = {
      name: fd.get('name'),
      runtime: fd.get('runtime'),
      source: {
        type: fd.get('sourceType'),
        repoUrl: fd.get('repoUrl'),
        branch: fd.get('branch'),
        deployToken: fd.get('deployToken'),
      },
      port: Number(fd.get('port')),
      extraTcpPorts,
      workingDir: fd.get('workingDir'),
      healthPath: fd.get('healthPath'),
      installCmd: fd.get('installCmd'),
      buildCmd: fd.get('buildCmd'),
      startCmd: fd.get('startCmd'),
      apiProxyTarget: fd.get('apiProxyTarget'),
      memoryLimitMb: fd.get('memoryLimitMb') ? Number(fd.get('memoryLimitMb')) : null,
      autoStart: fd.get('autoStart') === 'on',
      env,
      secretKeys,
    };
    try {
      await api(`/servers/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
      toast('Configuration saved.');
      await refresh();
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
    renderLogs();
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
    <form id="form-integrations" class="detail-section" autocomplete="off">
      <h2>Integration Settings (One-Time Setup)</h2>
      <p class="meta">Credentials are encrypted at rest in <code>/data/secrets.enc</code> and masked once saved.</p>

      <h3>PostgreSQL Admin Connection</h3>
      <div class="form-grid">
        <label>Postgres Add-on Hostname
          <input name="pgHost" autocomplete="off" value="${esc(pg.host || '')}" placeholder="db21ed7f-postgres-latest" />
        </label>
        <label>Port
          <input name="pgPort" type="number" autocomplete="off" value="${pg.port || 5432}" />
        </label>
        <label>Admin Username
          <input name="pgUser" autocomplete="off" value="${esc(pg.adminUser || 'postgres')}" />
        </label>
        <label>Admin Password (POSTGRES_PASSWORD)
          <input name="pgPass" type="text" class="secret-input" autocomplete="off" spellcheck="false" value="${esc(pg.adminPassword || '')}" placeholder="homeassistant" />
        </label>
      </div>

      <h3 style="margin-top:20px">Cloudflare Tunnel API (Optional — for Automatic Subdomain Routing)</h3>
      <p class="meta">Create a scoped Cloudflare API Token with <strong>Account → Cloudflare Tunnel: Edit</strong> and <strong>Zone → DNS: Edit</strong>.</p>
      <div class="form-grid">
        <label>Cloudflare Account ID
          <input name="cfAccountId" autocomplete="off" value="${esc(cf.accountId || '')}" placeholder="32-char account ID" />
        </label>
        <label>Cloudflare Tunnel ID
          <input name="cfTunnelId" autocomplete="off" value="${esc(cf.tunnelId || '')}" placeholder="UUID of your HAOS tunnel" />
        </label>
        <label>Cloudflare Zone ID (optional, auto-creates DNS CNAMEs)
          <input name="cfZoneId" autocomplete="off" value="${esc(cf.zoneId || '')}" placeholder="32-char zone ID for your domain" />
        </label>
        <label>Cloudflare API Token
          <input name="cfApiToken" type="text" class="secret-input" autocomplete="off" spellcheck="false" value="${esc(cf.apiToken || '')}" placeholder="Scoped API token" />
        </label>
      </div>

      <div class="actions" style="margin-top:14px">
        <button class="btn primary" type="submit">Save Integration Settings</button>
      </div>
    </form>

    <div class="detail-section docs">
      <h3>Fallback: Cloudflared <code>additional_hosts</code> YAML</h3>
      <p class="meta">If you prefer local Cloudflared configuration without a Cloudflare API token, paste this into your Cloudflared add-on:</p>
      <pre id="yaml-fallback">${esc(state.integrations.additionalHostsYaml || '')}</pre>
      <button class="btn" data-copy="${esc(state.integrations.additionalHostsYaml || '')}" type="button">Copy YAML</button>
    </div>
  `;

  $('#form-integrations').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    try {
      await api('/integrations', {
        method: 'PUT',
        body: JSON.stringify({
          postgres: {
            host: fd.get('pgHost'),
            port: Number(fd.get('pgPort') || 5432),
            adminUser: fd.get('pgUser'),
            adminPassword: fd.get('pgPass'),
          },
          cloudflare: {
            accountId: fd.get('cfAccountId'),
            tunnelId: fd.get('cfTunnelId'),
            zoneId: fd.get('cfZoneId'),
            apiToken: fd.get('cfApiToken'),
          },
        }),
      });
      toast('Integration settings saved.');
      await refresh();
    } catch (err) {
      toast(err.message, true);
    }
  };
}

function renderDocs() {
  const host = esc(state.system.hostname || 'local-test-server');
  $('#view-docs').innerHTML = `
    <div class="detail-section">
      <h2>Setup Guide — PostgreSQL &amp; Cloudflared on HAOS</h2>
      <p class="meta">Detected Test Server internal hostname: <strong>${host}</strong></p>

      <h3>1. PostgreSQL on HAOS (Fresh &amp; Existing Installs)</h3>
      <p><strong>Option A — Fresh Install:</strong> Install a HAOS PostgreSQL add-on (e.g. TimescaleDB/PostgreSQL), add per-app databases &amp; logins in its Configuration, start it, and copy its Hostname from the Info tab:</p>
      <pre>postgres://ampion:CHANGE_ME@&lt;postgres-addon-hostname&gt;:5432/ampion_dev</pre>
      <p><strong>Option B — Existing Install:</strong> Do <em>not</em> reinstall. Append a new database/user in your existing Postgres add-on config, or run in <code>psql</code> (zero restart):</p>
      <pre>CREATE ROLE ampion WITH LOGIN PASSWORD 'CHANGE_TO_STRONG_PASSWORD';
CREATE DATABASE ampion_dev OWNER ampion;</pre>
      <p class="meta">Safety: Never point a test server at the <code>homeassistant</code> database. Mark <code>DATABASE_URL</code> as <strong>Secret</strong> in Test Server.</p>

      <h3>2. Cloudflared HTTPS Tunnels (Fresh &amp; Existing Installs)</h3>
      <p>Each hosted app is reachable internally from Cloudflared at <code>http://${host}:&lt;port&gt;</code>:</p>
      <pre>Server #1 (port 3001) -&gt; http://${host}:3001
Server #2 (port 3002) -&gt; http://${host}:3002
Server #3 (port 3003) -&gt; http://${host}:3003</pre>
      <p><strong>Option A — Fresh Install:</strong> Add repository <code>https://github.com/brenner-tobias/addon-cloudflared</code>, create a tunnel in Cloudflare Zero Trust, paste <code>tunnel_token</code>, and map Public Hostnames to <code>http://${host}:3001</code>, etc.</p>
      <p><strong>Option B — Existing Install:</strong> Reuse your existing HAOS Cloudflared tunnel. For remote-managed tunnels, add Public Hostnames in Cloudflare Zero Trust (live immediately). For local config, append to <code>additional_hosts</code>:</p>
      <pre>additional_hosts:
  - hostname: app-test.yourdomain.site
    service: http://${host}:3001
  - hostname: app2-test.yourdomain.site
    service: http://${host}:3002</pre>
      <p class="meta">Never expose port <code>8099</code> (this Control Plane) through Cloudflared.</p>

      <h3>3. Running Multiple Servers Simultaneously</h3>
      <table>
        <thead><tr><th>Server</th><th>Runtime</th><th>Port</th><th>PostgreSQL DB</th><th>Cloudflared Service URL</th></tr></thead>
        <tbody>
          <tr><td>Ampion Pilot</td><td>Node.js 22</td><td>3001 (+ TCP 7001)</td><td>ampion_dev</td><td><code>http://${host}:3001</code></td></tr>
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
        if (!confirm(`Delete server "${id}" and its workspace?`)) return;
        await api(`/servers/${encodeURIComponent(id)}`, { method: 'DELETE' });
        toast(`Deleted ${id}`);
        setView('dashboard');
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
