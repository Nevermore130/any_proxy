# Any Proxy Deployment Design

Updated 2026-11-29. This document describes the deployment that is actually
running. It replaces the 2026-06-22 design, which packaged mitmproxy, exposed
an HTTP proxy on port `8088`, and persisted a CA directory. Those pieces were
removed. The service is a single Node process: a dashboard plus an explicit
app relay.

The 2026-06-13 MVP design is historical and still describes the old phone
proxy. Do not use it as the deployment or device-setup guide.

## Purpose

Rela Capture lets a tester point the Rela app at a relay URL. The service
forwards each request to the upstream API selected by `X-Rela-Original-Host`
and records the exchange in the dashboard.

Two ways of running it are both real device sessions:

- Local development: `npm run dev` or `npm run start` on a developer machine.
  A phone scans the dashboard QR code and sends traffic to the relay URL in
  that QR.
- Shared server: one Docker container on a Tencent Cloud CVM, reached through
  the host and through the `anyproxy.cpolar.top` tunnel.

The phone never inherits the URL in the browser address bar. After the scan,
the app calls the `relayBaseUrl` stored in the QR payload.

## Goals

- Run the dashboard, REST API, SSE stream, and `/relay/*` in one process.
- Build that process into one image and start it with `docker compose up -d --build`.
- Let a phone bind by scanning the dashboard QR, locally or against the server.
- Make the relay URL in the QR an address the phone can actually reach.
- Keep `npm run dev` as the local watch workflow.

## Non-Goals

- No mitmproxy, system proxy, CA installer, or proxy port.
- No token authentication or IP allowlist in the application.
- No Kubernetes, Tencent TKE, or load balancer managed by this repo.
- No HTTPS terminator inside the container. TLS for the public name ends at
  the tunnel.
- No GitHub Actions, deployment environments, or automatic release pipeline.
- No capture database. Flows stay in memory.

## Runtime

```mermaid
flowchart LR
  Phone["Rela app"] -->|"calls relayBaseUrl from the QR"| Entry["Tunnel, host nginx, or :5177"]
  Dev["Developer browser"] -->|"dashboard on :5177"| Node["Node dashboard + relay"]
  Entry --> Node
  Node -->|"X-Rela-Original-Host, else fallback origin"| Upstream["Rela API origins"]
  Node --> Store["in-memory flow store"]
```

The process listens on `RELA_CAPTURE_DASHBOARD_HOST`:`RELA_CAPTURE_DASHBOARD_PORT`,
default `0.0.0.0:5177`. That one port serves:

- the dashboard (`dist/public`, then the legacy `public/` directory)
- `/api/*`, including `GET /api/status` and `GET /api/session/qr.svg`
- `ANY /relay/<project-path>/*`

A project owns its relay path. The built-in `热拉` project is `/relay/rela`.
The app keeps the normal `Host` header pointed at the relay and sends the
upstream host separately:

```text
X-Rela-Original-Host: api.rela.me
```

`RELA_RELAY_TARGET_ORIGIN` is only the fallback when that header is missing or
names a host outside the project's allowlist. The default is
`https://api.rela.me`.

## Address The Device Calls

Binding a device does not push a callback into the app. The dashboard encodes
the current relay URL into a QR payload, the app reads that payload, and later
API calls go to that URL.

`GET /api/session/qr.svg` returns an SVG of this JSON:

```json
{
  "type": "rela_capture_session",
  "version": 1,
  "relayBaseUrl": "http://<advertised-host>/relay/rela",
  "sessionId": "cap_...",
  "headerName": "X-Rela-Capture-Session"
}
```

`relayBaseUrl` is `<public origin><project relay path>`. The public origin
comes from `RELA_CAPTURE_ADVERTISE_HOST` when it is set to a concrete host.
`0.0.0.0` and `::` are ignored. With no advertised host, the server picks the
first non-internal IPv4 address, preferring a private LAN address, and falls
back to `localhost`.

Port rules for that origin:

- An IP address or `localhost` keeps the dashboard port, so a LAN session is
  `http://192.168.x.x:5177/relay/rela`.
- A DNS name with no explicit port is published without `:5177`, so
  `anyproxy.cpolar.top` becomes `http://anyproxy.cpolar.top/relay/rela`.
- A host written with a port, such as `capture.example.com:5177`, keeps that
  port.

Open **绑定设备** in the dashboard to show the QR for the selected project.
The Relay Base URL field on that dialog is the same value the phone will call.
Copying a different host into the app, or expecting the phone to use the
dashboard tab's host, sends the traffic somewhere else. The capture list only
shows requests that arrive on the scanned relay path with the scanned session
header.

## Local Device Debugging

Local development is a real device session, not a browser-only preview.

```bash
npm install
npm run build:client
npm run dev
```

`npm run start` is the same server without the file watcher. The process
listens on `0.0.0.0:5177` unless the host or port env vars say otherwise.
`npm run dev` serves the dashboard from `dist/public`, so `build:client` has
to be run first; the watcher recompiles the server but does not rebuild the
client bundle.

On a machine with a LAN address and no `RELA_CAPTURE_ADVERTISE_HOST`, the QR
contains that LAN address and port `5177`. The phone has to be on a network
that can open that exact host and port. Same-LAN Wi-Fi is the normal case.
`localhost` in the QR only works for a client on the same machine, so it is
not a phone target.

To point a locally running server's QR at an address the phone can reach
another way, set the advertised host before starting:

```bash
RELA_CAPTURE_ADVERTISE_HOST=192.168.1.20 npm run dev
```

or, when the phone should use the shared tunnel instead of the laptop:

```bash
RELA_CAPTURE_ADVERTISE_HOST=anyproxy.cpolar.top npm run dev
```

The second form puts `http://anyproxy.cpolar.top/relay/rela` in the QR. The
phone then talks to the tunnel, not to the laptop, even though the dashboard
was opened on the laptop. Set the advertised host to the address the phone
should call.

## Docker Image

`Dockerfile` is a three-stage build on `node:22-trixie-slim`:

1. `npm ci` from `package-lock.json`.
2. `npm run build`, which compiles the server to `dist/server`, bundles the
   dashboard to `dist/public`, and copies `whats-new.json` to `dist/`.
3. A runtime stage that installs production dependencies only, copies `dist/`,
   creates `/app/data` owned by `node`, and runs as `USER node`.

The container command is `npm run start:prod`, which is
`node dist/server/index.js`. The image sets:

```text
NODE_ENV=production
RELA_CAPTURE_DASHBOARD_HOST=0.0.0.0
RELA_CAPTURE_DASHBOARD_PORT=5177
RELA_CAPTURE_MAX_FLOWS=5000
RELA_CAPTURE_BODY_PREVIEW_BYTES=32768
RELA_CAPTURE_FLOW_TTL_SECONDS=600
```

`EXPOSE 5177`. The image healthcheck requests
`http://127.0.0.1:$RELA_CAPTURE_DASHBOARD_PORT/api/status`.

There is no mitmproxy install and no Python runtime in the image.

## Docker Compose

`docker-compose.yml` defines one service, `any-proxy`:

- builds the local `Dockerfile` and tags `any-proxy:latest`
- `restart: unless-stopped`
- publishes `${RELA_CAPTURE_DASHBOARD_PORT:-5177}` on the same port in the
  container
- passes `RELA_CAPTURE_ADVERTISE_HOST`, `RELA_RELAY_TARGET_ORIGIN`, and the
  capture limit variables through from `.env`
- mounts the named volume `capture-data` at `/app/data`
- repeats the `/api/status` healthcheck

`.env.example` is the template; `.env` itself is gitignored and is created on
the server.

Start and check:

```bash
cp .env.example .env
docker compose up -d --build
docker compose ps
curl http://127.0.0.1:5177/api/status
```

## Production Topology

Observed on 2026-11-29. The repository does not contain the host nginx config
or the tunnel client config; those live on the CVM.

| Entry | What answers |
| --- | --- |
| `https://anyproxy.cpolar.top` and `http://anyproxy.cpolar.top` | cpolar tunnel. DNS points at a cpolar edge, not at the CVM. TLS stops at the tunnel. |
| `http://111.229.187.209/` | nginx 1.24.0 on the CVM proxies port 80 to the same Node process. |
| `http://111.229.187.209:5177/` | the published container port, with no nginx in front. |

All three return the same dashboard bundle and the same service identity.
The container's own interface is a Docker bridge address (`eth0`, `172.19.0.2`
when last checked), which is why `RELA_CAPTURE_ADVERTISE_HOST` must be set.
On the server it is `anyproxy.cpolar.top`, so the QR and `/api/status` publish:

```text
http://anyproxy.cpolar.top/relay/rela
```

The fallback upstream is `https://api.rela.me`.

The image currently serving was built on 2026-09-05 10:11:04 UTC, immediately
after `main` commit `853d385`. The dashboard bundle hash matches a local
`npm run build` of that commit. Nothing in GitHub Actions deploys it. The
release step is a person or a host script running `docker compose up -d --build`
on the CVM. The CVM security group has to allow the inbound ports that are
actually used: `80` for the host proxy, `5177` for direct access, and whatever
the cpolar client uses outbound.

## Persistence

Captured flows are in memory. `RELA_CAPTURE_FLOW_TTL_SECONDS` defaults to 600
and `RELA_CAPTURE_MAX_FLOWS` defaults to 5000. A restart clears them.

Rules and projects are written to `/app/data/rules.json` and
`/app/data/projects.json`. The image creates that directory and gives it to
the `node` user, because the rest of `/app` is owned by root and the process
cannot create the directory itself. Compose mounts the named volume
`capture-data` there, so the files survive a restart and `docker compose up -d
--build`. `docker compose down` keeps the volume. `docker compose down -v`
deletes it.

Docker copies the image directory's ownership into a named volume the first
time that volume is used. A new `capture-data` volume therefore stays writable
by `node`. Do not replace it with a bind mount of a root-owned host directory;
that brings back `EACCES` for the `node` user.

## Security

The dashboard, its APIs, and the relay have no token and no application
allowlist. Anyone who can open one of the three public entries can read
captured traffic, change rules, and send requests through the relay. Captured
exchanges can contain identifiers and credentials. Restrict the CVM security
group to trusted networks where that is possible, and treat the tunnel
hostname as a secret-bearing surface even though it is not authenticated.

## Verification

- `npm run build` produces `dist/server/index.js` and `dist/public`.
- `npm run start:prod` serves `/api/status` and the dashboard.
- With a LAN address and no advertised host, the QR `relayBaseUrl` uses that
  LAN address and port `5177`.
- `RELA_CAPTURE_ADVERTISE_HOST=anyproxy.cpolar.top` publishes
  `http://anyproxy.cpolar.top/relay/rela` with no port.
- An advertised value that already includes a port keeps that port.
- A phone bound from the QR sends its next API calls to that `relayBaseUrl`,
  and those calls show up on the capture list for the scanned session.
- As the `node` user, creating a rule and a project writes
  `/app/data/rules.json` and `/app/data/projects.json`. A new process started
  from the same directory loads both. The `capture-data` volume is what keeps
  that directory across a container rebuild.
- `docker compose ps` on the server shows `any-proxy` healthy, and
  `curl http://127.0.0.1:5177/api/status` succeeds on the CVM.
