# Changelog

## 0.2.12

- **Complete Delete Option:** Deleting a server now opens a confirmation dialog with opt-in checkboxes (plus a **Select All (Complete Delete)** button) to also drop its provisioned PostgreSQL database & role, remove its Cloudflare Tunnel ingress routes & matching DNS CNAME records, delete its `/share/test-server/<id>` folder, and clear in-memory supervisor/log state.

## 0.2.11

- **Upload Pipeline Performance & Hang Fixes:**
  - Streamed archive uploads directly to disk instead of buffering up to 100 MB in RAM (and handled client aborts cleanly).
  - Switched `unzip` to quiet mode (`unzip -q -o`) and made archive validation async (`execFile` with 30s timeout) so extracting thousands of files no longer floods `stdout`/SSE logs or blocks the Pi 4 event loop.
  - Throttled Live Logs DOM rendering via `requestAnimationFrame` so high-volume build/extract output never freezes the browser tab.
  - Added a 3-minute XHR upload timeout with a clear error message.

## 0.2.10

- **Live Upload Progress & Completion Status:** Added a real-time progress bar (`XMLHttpRequest` upload progress), `Extracting on server...` state, and a persistent green `✓ Complete: <file> extracted (X MB, N files) at HH:MM:SS` (or red error) banner directly inside the **Upload Archive** card.

## 0.2.9

- **Auto-Unwrap Nested Archives:** Uploaded `.zip`/`.tar.gz` archives containing a single top-level folder (ignoring `__MACOSX`) are now automatically unwrapped into the workspace root so `Working Dir: .` works out of the box.

## 0.2.8

- **Archive Upload Fixes:** Increased archive inspection buffer from 1 MB to 20 MB (preventing `ENOBUFS` failures on large zips/tarballs), stopped the server before replacing `repo/`, returned clean `400` errors on corrupt/empty archives, and added live uploading button feedback + `413` size hint in the UI.

## 0.2.7

- Changed PostgreSQL and Cloudflare integration errors from HTTP `502` to `422` so Cloudflare's edge proxy no longer replaces JSON error details with a generic `502 Bad Gateway` HTML page.
- Added `PGCONNECT_TIMEOUT=5` and explicit `ENOENT` handling for `psql`.

## 0.2.6

- **Deploy/Build Safety:** `Pull & Rebuild` and `Run Build` now stop a running/crash-looping server before pulling or running `npm ci` so `node_modules` is never modified out from under a live process.
- **Server Detail UI:** Converted Configuration & Environment from `<form>` to `<div>` + `<button type="button">` (preventing Chrome Password Manager interception) and re-rendered Detail immediately after Save so newly saved secrets mask to `********`.
- **Settings Load Race:** Opening the **Settings** tab now fetches fresh `/api/integrations` state on tab switch so it never shows blank on slow initial loads.
- **SSH Deploy Keys & Pi 4 Performance:** Moved SSH `known_hosts` and temp deploy keys into `/data/apps` (writable by `appuser`) and skipped redundant recursive `chown -R` on every process start when `repo/` is already owned by `appuser`.

## 0.2.5

- Switched Postgres Admin Key and Cloudflare API Token inputs to single-line `<textarea>` elements (which Chrome's Password Manager ignores completely).
- Added `Cache-Control: no-store`, asset cache-busting (`?v=0.2.5`), and a visible UI version badge in the top bar so Home Assistant Ingress never serves stale cached UI scripts.

## 0.2.4

- Fixed a bug where the 5-second background telemetry refresh re-rendered the **Settings** tab and cleared unsaved input while typing.
- Converted the **Settings** panel from a `<form>` submit to a non-form `<div>` with non-login input names (`autocomplete="one-time-code"`, `data-lpignore="true"`) so Chrome's Password Manager never intercepts typing or saving.

## 0.2.3

- **1-Click PostgreSQL Provisioning:** Added a **Settings (Postgres & Cloudflare)** tab and per-server **Provision Postgres DB** flow that automatically creates isolated roles/databases (blocking reserved DBs like `homeassistant` and `postgres`) and stores encrypted `DATABASE_URL` secrets.
- **1-Click Cloudflare Tunnel & DNS Routing:** Automatically upserts Cloudflare Tunnel Public Hostname routes and proxied DNS CNAME records via the Cloudflare API (plus a copyable `additional_hosts:` YAML fallback).
- **Private Git Repository Support:** Added `openssh-client` and support for GitHub Fine-Grained PATs, GitLab/Bitbucket `user:token` HTTPS auth, and ephemeral SSH deploy keys directly in **+ New Server** and **Server Detail** (never written to `.git/config`).
- **UI & Branding:** Added `icon.png` and `logo.png` for the HAOS Add-on Store, suppressed Chrome password-manager save prompts on config forms, and streamlined `DOCS.md` and the in-app **Docs** tab around the Web UI workflow.
- **Security Hardening:** Added zip-slip/tar-slip & symlink pre-validation on archive uploads, non-root `appuser` privilege drop for build/deploy steps, SSRF blocking on `apiProxyTarget`, strict CSP & security headers, and preserved encrypted secrets on partial server updates.

## 0.1.0

- Initial release of the `test-server` HAOS Add-on.
- Multi-server process supervisor supporting Node.js 22, Python 3.12, Go/Binary, and built-in Static SPA runtimes.
- Home Assistant Ingress Web UI (`:8099`) with live SSE logs, encrypted secrets (`/data/secrets.enc`), port conflict detection (`409`), crash-loop backoff, `autoStart` recovery, and setup docs.
