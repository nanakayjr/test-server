# Test Server Add-on Documentation

`test-server` lets you host **multiple Node.js, Python, Go/binary, or static SPA test servers simultaneously** on Home Assistant OS (HAOS) without Docker-in-Docker, managed through the built-in Home Assistant Ingress Web UI.

---

## 1. Setting Up PostgreSQL on HAOS

Each test server should use its **own dedicated database** (for example, `ampion_dev`, `app2_dev`) so schemas, migrations, and test resets never collide with Home Assistant or other test servers.

### Option A — Fresh PostgreSQL Install on HAOS
1. Open **Home Assistant → Settings → Add-ons → Add-on Store**.
2. Add a PostgreSQL add-on repository if not already installed (for example, **TimescaleDB / PostgreSQL**, slug `a0d7b954_timescaledb`).
3. Install the **PostgreSQL** add-on.
4. Open the PostgreSQL add-on's **Configuration** tab and define your databases, logins, and rights:
   ```yaml
   databases:
     - ampion_dev
     - app2_dev
   logins:
     - username: ampion
       password: "CHANGE_TO_STRONG_PASSWORD"
     - username: app2
       password: "CHANGE_TO_STRONG_PASSWORD"
   rights:
     - username: ampion
       database: ampion_dev
     - username: app2
       database: app2_dev
   ```
5. Enable **Start on boot** and **Watchdog**, then click **Start**.
6. Open the PostgreSQL add-on's **Info** tab and note its **Hostname** (for example, `a0d7b954-timescaledb`).
7. In `Test Server`, set each server's `DATABASE_URL` environment variable (marked as **Secret**):
   ```text
   postgres://ampion:CHANGE_TO_STRONG_PASSWORD@<postgres-addon-hostname>:5432/ampion_dev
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
       - ampion_dev         # new server #1
       - second_app_dev     # new server #2
     ```
   - Save and restart the PostgreSQL add-on.
2. **Or via `psql` (zero-restart, works with any Postgres add-on or external Postgres):**
   ```sql
   CREATE ROLE ampion WITH LOGIN PASSWORD 'CHANGE_TO_STRONG_PASSWORD';
   CREATE DATABASE ampion_dev OWNER ampion;
   ```
3. Copy your existing PostgreSQL add-on's **Hostname** from its **Info** tab and set `DATABASE_URL` in `Test Server`:
   ```text
   postgres://ampion:CHANGE_TO_STRONG_PASSWORD@<existing-postgres-hostname>:5432/ampion_dev
   ```
4. **Safety Checklist:**
   - Never point a test server at the `homeassistant` database.
   - Use least-privilege per-app roles (no `SUPERUSER` needed for normal migrations).
   - Keep separate databases for live staging data (`ampion_dev`) vs. automated test suites (`ampion_test`).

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
| **Ampion Pilot** | Node.js 22 | `3001` (+ TCP `7001`) | `ampion_dev` | `app-test.intellicasa.site`, `api-test.intellicasa.site` |
| **Billing Sandbox** | Python 3.12 | `3002` | `billing_dev` | `billing-test.intellicasa.site` |
| **Marketing Preview** | Static SPA | `3003` | *(none)* | `preview.intellicasa.site` |

> **Security Note:** Never expose port `8099` (the Test Server Control Plane) through Cloudflared. Access the Control Plane exclusively through the Home Assistant sidebar (Ingress).
