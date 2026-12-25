# Test Server Add-on Documentation

`test-server` lets you host **multiple Node.js 22, Python 3.12, Go/binary, or static SPA test servers simultaneously** on Home Assistant OS (HAOS) without Docker-in-Docker, managed entirely through the Home Assistant Ingress Web UI.

---

## 1. One-Time Setup (`Settings` Tab)

Open **Test Server** in the Home Assistant sidebar and go to **Settings (Postgres & Cloudflare)**:

### PostgreSQL Admin Connection
1. Install and start a PostgreSQL add-on on HAOS (prefer a **pinned major version** like PostgreSQL 15, or disable **Auto-update** on `Postgres latest` so a future major-version bump does not break your data directory).
2. Copy the PostgreSQL add-on's **Hostname** from its **Info** tab (e.g., `db21ed7f-postgres-latest` or `a0d7b954-timescaledb`).
3. In **Test Server → Settings**, enter the **Hostname**, **Port** (`5432`), **Admin Username** (`postgres`), and **Admin Password** (`POSTGRES_PASSWORD`).

### Cloudflare Tunnel API (Optional — Automatic Subdomain Routing)
1. In **Cloudflare Zero Trust**, create a scoped API Token with:
   - **Account → Cloudflare Tunnel: Edit**
   - **Zone → DNS: Edit**
2. In **Test Server → Settings**, enter your **Account ID**, **Tunnel ID**, **Zone ID**, and **API Token**.
3. Click **Save Integration Settings** (all passwords and tokens are encrypted at rest in `/data/secrets.enc` and masked as `********`).

*(If you don't use the Cloudflare API, **Settings** automatically generates a copyable `additional_hosts:` YAML block for local Cloudflared configs.)*

---

## 2. Adding & Deploying a Server (`+ New Server`)

1. Click **+ New Server** and fill in:
   - **Server ID (slug):** Short lowercase name (e.g., `app-1`).
   - **Runtime:** `Node.js 22`, `Python 3.12`, `Go / Binary`, or `Static SPA`.
   - **Source:** Git Repository (public or private), Archive Upload (`.zip` / `.tar.gz`), or HA Share (`/share/test-server/<server-id>`).
   - **Install / Build / Start Commands:** e.g., `npm ci`, `npm run build`, `node dist/server.js` (leave Start Command blank for built-in Static SPA hosting).
   - **Auto-Provision Postgres DB (optional):** Enter a database name (e.g., `app_1_dev`). `test-server` automatically creates the role + database and saves the encrypted `DATABASE_URL` secret to the server.
   - **Domains / Subdomains (optional):** Comma-separated hostnames (e.g., `app-test.yourdomain.site`). `test-server` automatically adds the Cloudflare Tunnel route (`http://<test-server-hostname>:<port>`) and creates the proxied DNS CNAME.
2. Open **Manage & Logs** on the server card → click **Pull & Rebuild** → wait for `Build finished.` in the `build` log tab → click **Start**.

---

## 3. Private Git Repositories

Paste credentials into **Private Git Token / SSH Key** when creating or editing a server (stored encrypted in `/data/secrets.enc`, never written to `.git/config`):

- **GitHub (Recommended):** Create a **Fine-Grained PAT** scoped to the target repo with **Contents: Read-only** and paste `github_pat_...`.
- **GitLab / Bitbucket / Gitea (HTTPS):** Paste `oauth2:<token>` or `<username>:<app_password>`.
- **SSH Deploy Key:** Set Git Repo URL to `git@github.com:<owner>/<repo>.git` (or `ssh://...`) and paste the full private key (`-----BEGIN OPENSSH PRIVATE KEY----- ...`).

---

## 4. Web UI Overview

- **Servers Tab:** Host RAM/CPU/running telemetry bar, server cards with live status badges (`RUNNING`, `STARTING`, `UNHEALTHY`, `STOPPED`, `CRASHED`), internal Cloudflared URL, clickable `https://` domain links, and quick actions (**Start**, **Stop**, **Restart**, **Pull & Rebuild**, **Manage & Logs**).
- **Manage & Logs (Server Detail):**
  - **Database & Domains:** 1-click Postgres DB provisioning and Cloudflare route/DNS sync.
  - **Live Logs:** Real-time SSE stream with `All` / `stdout` / `stderr` / `build` filters, **Clear**, and **Download**.
  - **Upload Archive:** Upload `.zip` or `.tar.gz` directly from the browser.
  - **Configuration & Environment:** Edit commands, ports, health check path, memory limit, `autoStart`, and env vars with per-key **Secret** encryption toggles.
- **Settings Tab:** One-time encrypted Postgres & Cloudflare credentials + fallback `additional_hosts:` YAML.
- **Docs Tab:** Built-in quick reference pre-filled with this add-on's actual internal hostname.

---

## 5. Multi-Server Example

| Server | Runtime | Port | PostgreSQL DB | Public Hostname(s) |
| --- | --- | --- | --- | --- |
| **app_1 Pilot** | Node.js 22 | `3001` (+ TCP `7001`) | `app_1_dev` | `app-test.yourdomain.site`, `api-test.yourdomain.site` |
| **Billing Sandbox** | Python 3.12 | `3002` | `billing_dev` | `billing-test.yourdomain.site` |
| **Marketing Preview** | Static SPA | `3003` | *(none)* | `preview.yourdomain.site` |

> **Security Notes:**
> - Never expose port `8099` (the Test Server Control Plane) through Cloudflared — access it exclusively through Home Assistant Ingress.
> - Reserved databases (`homeassistant`, `postgres`, `template0`, `template1`) are blocked from provisioning to protect Home Assistant.
