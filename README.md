# Test Server — Home Assistant OS Add-on Repository

Host multiple **Node.js 22**, **Python 3.12**, **Go/Binary**, or **Static SPA** test/staging servers simultaneously on Home Assistant OS (HAOS) without Docker-in-Docker, managed via the built-in Home Assistant Ingress Web UI.

> **Note on HACS vs. Home Assistant Add-on Store:**  
> This repository is a **Home Assistant OS Add-on Repository** (Supervisor container), **not** a HACS integration. HACS only installs Home Assistant Core components (`custom_components/`, frontend cards, themes), whereas HAOS Add-ons are installed through **Settings → Add-ons → Add-on Store → Repositories**.

## Installation on Home Assistant OS

[![Open your Home Assistant instance and show the add add-on repository dialog with a specific repository URL pre-filled.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fnanakayjr%2Ftest-server)

Or manually:
1. Open **Home Assistant → Settings → Add-ons → Add-on Store**.
2. Click the top-right **⋮** menu → **Repositories**.
3. Add `https://github.com/nanakayjr/test-server` and click **Add**.
4. Install **Test Server**, enable **Start on boot**, and open **Test Server** from the Home Assistant sidebar.

## Add-ons Included

- **[Test Server](./test-server/DOCS.md)** — Multi-app process supervisor, Ingress Web UI (`:8099`), encrypted secrets, live SSE log streaming, and built-in PostgreSQL & Cloudflared setup guides.
