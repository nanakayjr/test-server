# Test Server Add-on Documentation

`test-server` lets you host **multiple Node.js, Python, Go/binary, or static SPA test servers simultaneously** on Home Assistant OS (HAOS) without Docker-in-Docker, managed through the built-in Home Assistant Ingress Web UI.

---

## Quick Start — 1-Click Config Flow (Recommended)

You do **not** need to run `psql` or edit Cloudflare routes manually for every server:

1. Open **Test Server** in the Home Assistant sidebar → go to the **Settings (Postgres & Cloudflare)** tab once:
   - **PostgreSQL Admin Connection:** Enter your Postgres add-on **Hostname** (from its Info tab, e.g., `db21ed7f-postgres-latest`) and `POSTGRES_PASSWORD`.
   - **Cloudflare Tunnel API (optional):** Enter your **Account ID**, **Tunnel ID**, **Zone ID**, and a scoped **API Token** (`Account → Cloudflare Tunnel: Edit` + `Zone → DNS: Edit`).
   - Click **Save Integration Settings** (credentials are encrypted at rest in `/data/secrets.enc`).
2. Click **+ New Server**, fill in your repo (public or private), optional **Auto-Provision Postgres DB** name (e.g., `app_1_dev`), and optional **Domains / Subdomains** (e.g., `app-test.yourdomain.site`).
   - `test-server` automatically creates the Postgres role + database, writes the encrypted `DATABASE_URL` secret to that server, and syncs the Cloudflare Tunnel route + proxied DNS CNAME.

---

## Deploying from Private Git Repositories

`test-server` supports private GitHub, GitLab, Bitbucket, and self-hosted Git repositories without writing credentials into `.git/config`:

- **GitHub (Recommended — Fine-Grained Personal Access Token):**
  1. Create a Fine-Grained PAT scoped to **Contents: Read-only** for the target repository.
  2. In `+ New Server` (or Server Detail), set **Git Repo URL** to `https://github.com/<owner>/<repo>.git` and paste the token into **Private Git Token / SSH Key**.
- **GitLab / Bitbucket / Gitea (HTTPS):**
  - Paste `oauth2:<gitlab_token>` (GitLab) or `<username>:<app_password>` (Bitbucket) into **Private Git Token / SSH Key**.
- **SSH Deploy Key (Any Git Host):**
  - Set **Git Repo URL** to `git@github.com:<owner>/<repo>.git` (or `ssh://...`) and paste the full PEM/OpenSSH private key (`-----BEGIN OPENSSH PRIVATE KEY----- ...`) into **Private Git Token / SSH Key**.
  - The key is stored encrypted in `/data/secrets.enc`, materialized to a `0600` temp file only during `git clone`/`git fetch`, and deleted immediately afterward.

---

## 1. Setting Up PostgreSQL on HAOS (Manual Reference)

Each test server should use its **own dedicated database** (for example, `app_1_dev`, `app2_dev`) so schemas, migrations, and test resets never collide with Home Assistant or other test servers.

### Option A — Fresh PostgreSQL Install on HAOS
1. Open **Home Assistant → Settings → Add-ons → Add-on Store**.
2. Install a PostgreSQL add-on (either a **pinned version** like `PostgreSQL 15` / `TimescaleDB`, or `Postgres latest`).
   > **Version tip:** Prefer a **pinned major version** (e.g., PostgreSQL 15/16/17) over `latest`, or turn **Auto-update** off on `Postgres latest` so a future major-version bump does not break your existing data directory.
3. Configure databases & users depending on which add-on you installed:
   - **If your add-on has `databases:` / `logins:` / `rights:` in Configuration (e.g., TimescaleDB):**
     ```yaml
     databases:
       - app_1_dev
       - app_2_dev
     logins:
       - username: app_1
         password: "CHANGE_TO_STRONG_PASSWORD"
       - username: app_2
         password: "CHANGE_TO_STRONG_PASSWORD"
     rights:
       - username: app_1
         database: app_1_dev
       - username: app_2
         database: app_2_dev
     ```
   - **If your add-on only has `env_vars` and `POSTGRES_PASSWORD` (e.g., `Postgres latest`):**
     1. Set a strong `POSTGRES_PASSWORD`, enable **Start on boot**, and click **Start**.
     2. Note the add-on's **Hostname** from its **Info** tab (e.g., `db21ed7f-postgres-latest`).
     3. Connect once via `psql` from the HAOS Terminal add-on (run `apk add postgresql-client` if needed):
        ```bash
        psql "postgres://postgres:<POSTGRES_PASSWORD>@<postgres-addon-hostname>:5432/postgres"
        ```
        *(Or connect from your laptop with DBeaver/pgAdmin if you temporarily map port `5432` under **Network**.)*
     4. Create a dedicated role and database for each test server:
        ```sql
        CREATE ROLE app_1 WITH LOGIN PASSWORD 'CHANGE_TO_STRONG_PASSWORD';
        CREATE DATABASE app_1_dev OWNER app_1;
        ```
4. Enable **Start on boot** and **Watchdog**, then verify the add-on is running.
5. Open the PostgreSQL add-on's **Info** tab and note its **Hostname** (for example, `a0d7b954-timescaledb` or `db21ed7f-postgres-latest`).
6. In `Test Server`, set each server's `DATABASE_URL` environment variable (marked as **Secret**):
   ```text
   postgres://app_1:CHANGE_TO_STRONG_PASSWORD@<postgres-addon-hostname>:5432/app_1_dev
   ```
   > Containers on HAOS communicate over the internal Docker network using the add-on's **Hostname**. Do **not** expose port `5432` to the internet.

### Option B — Using an Existing PostgreSQL Install on HAOS
If you already run PostgreSQL on HAOS (for Home Assistant's recorder or another add-on), **do not reinstall it** — create a separate database and role for each test server:

1. **Via Add-on Configuration (if supported):**
   - Open your existing PostgreSQL add-on → **Configuration**.
   - **Append** (never remove existing entries) a new database and user:
     ```yaml
     databases:
       - homeassistant      # existing — keep untouched
       - app_1_dev         # new server #1
       - app_2_dev     # new server #2
     ```
   - Save and restart the PostgreSQL add-on.
2. **Or via `psql` (zero-restart, works with any Postgres add-on or external Postgres):**
   ```sql
   CREATE ROLE app_1 WITH LOGIN PASSWORD 'CHANGE_TO_STRONG_PASSWORD';
   CREATE DATABASE app_1_dev OWNER app_1;
   ```
3. Copy your existing PostgreSQL add-on's **Hostname** from its **Info** tab and set `DATABASE_URL` in `Test Server`:
   ```text
   postgres://app_1:CHANGE_TO_STRONG_PASSWORD@<existing-postgres-hostname>:5432/app_1_dev
   ```
4. **Safety Checklist:**
   - Never point a test server at the `homeassistant` database.
   - Use least-privilege per-app roles (no `SUPERUSER` needed for normal migrations).
   - Keep separate databases for live staging data (`app_1_dev`) vs. automated test suites (`app_1_test`).

---

## 2. Setting Up Cloudflared (HTTPS Tunnels) on HAOS

Cloudflared gives every test server automatic HTTPS on your own domain without opening router ports or configuring dynamic DNS.

### Finding Your `test-server` Internal Address
1. Open the **`Test Server`** add-on's **Info** tab in Home Assistant and note its **Hostname** (for example, `local-test-server` or `<repo-hash>-test-server`).
2. Each hosted server inside `test-server` is reachable from Cloudflared at:
   ```text
   http://<test-server-hostname>:<server-port>
   ```
   - Server #1 (port `3001`) → `http://<test-server-hostname>:3001`
   - Server #2 (port `3002`) → `http://<test-server-hostname>:3002`
   - Server #3 (port `3003`) → `http://<test-server-hostname>:3003`

### Option A — Fresh Cloudflared Install on HAOS
1. Open **Home Assistant → Settings → Add-ons → Add-on Store → Repositories** and add `https://github.com/brenner-tobias/addon-cloudflared`.
2. Install the **Cloudflared** add-on.
3. In **Cloudflare Zero Trust Dashboard** (`one.dash.cloudflare.com`):
   - Go to **Networks → Tunnels → Create a tunnel → Cloudflared**.
   - Name the tunnel (e.g., `haos-pi4`) and copy the **Tunnel Token**.
4. In the HAOS **Cloudflared** add-on **Configuration**, paste `tunnel_token`, enable **Start on boot**, and click **Start**.
5. Back in **Cloudflare Zero Trust → your tunnel → Public Hostname**, add one Public Hostname per test server:
   | Subdomain | Domain | Service Type | URL |
   | --- | --- | --- | --- |
   | `app-test` | `yourdomain.site` | `HTTP` | `<test-server-hostname>:3001` |
   | `api-test` | `yourdomain.site` | `HTTP` | `<test-server-hostname>:3001` |
   | `app2-test` | `yourdomain.site` | `HTTP` | `<test-server-hostname>:3002` |

### Option B — Using an Existing Cloudflared Install on HAOS
If you already run Cloudflared on HAOS, **do not install a second Cloudflared add-on** — reuse your existing tunnel:

1. **Remote-Managed Tunnel (Zero Trust Tunnel Token):**
   - Open **Cloudflare Zero Trust → Networks → Tunnels → select your existing HAOS tunnel → Public Hostname → Add a public hostname**.
   - Point each hostname to `http://<test-server-hostname>:<port>`. No Cloudflared restart is required.
2. **Local Configuration (`additional_hosts`):**
   - Open your existing **Cloudflared** add-on → **Configuration** and append entries under `additional_hosts`:
     ```yaml
     additional_hosts:
       - hostname: app-test.yourdomain.site
         service: http://<test-server-hostname>:3001
       - hostname: api-test.yourdomain.site
         service: http://<test-server-hostname>:3001
       - hostname: app2.yourdomain.site
         service: http://<test-server-hostname>:3002
     ```
   - Save and restart the Cloudflared add-on.
3. **Migrating a Hostname from a Laptop Tunnel:**
   - In **Cloudflare DNS → Records**, delete the old CNAME pointing to `<old-laptop-tunnel-id>.cfargotunnel.com`, then add the Public Hostname on your HAOS tunnel (or update the CNAME target to `<haos-tunnel-id>.cfargotunnel.com`). Stop the old laptop tunnel once verified.

---

## 3. Running Multiple Servers Simultaneously — Quick Example

| Server | Runtime | Port | PostgreSQL DB | Cloudflared Hostname(s) |
| --- | --- | --- | --- | --- |
| **app_1 Pilot** | Node.js 22 | `3001` (+ TCP `7001`) | `app_1_dev` | `app-test.intellicasa.site`, `api-test.intellicasa.site` |
| **Billing Sandbox** | Python 3.12 | `3002` | `billing_dev` | `billing-test.intellicasa.site` |
| **Marketing Preview** | Static SPA | `3003` | *(none)* | `preview.intellicasa.site` |

> **Security Note:** Never expose port `8099` (the Test Server Control Plane) through Cloudflared. Access the Control Plane exclusively through the Home Assistant sidebar (Ingress).
