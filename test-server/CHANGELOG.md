# Changelog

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
