# Tripics

A private, always-on web app for trip photos. One owner creates trip albums and invites friends with roles. Everyone uploads photos and videos **in original quality into the owner's Google Drive**, and faces are grouped into people automatically. Recurring cost: 0.

Built from the *Tripics / TripSnap Product Requirements Document (Draft v1, 26 Nov 2026)*.

## What's in v1

| Area | What works |
| --- | --- |
| Sign-in | Google sign-in for everyone (`openid email profile`). The owner grants `drive.file` once; the refresh token is stored AES-256-GCM encrypted. 30-day rolling httpOnly session cookie. Sign out, "sign out everyone". |
| Trips | Create / edit / archive (read-only) / delete with typed confirmation (originals go to Drive trash). Each trip is a Drive folder `Tripics/<name> (<id>)/`. Cover photo. |
| Roles | Admin / Editor / Viewer per trip, enforced on every API and media request. The owner is implicitly admin everywhere. A trip always keeps one admin. |
| Invites | 128-bit link tokens (stored as SHA-256 only) with role, expiry, max uses; reset link; email-locked invites; optional "approve joins"; WhatsApp / share sheet. |
| Upload | Files, whole folders, or drag-and-drop. SHA-256 per file in the browser, duplicates skipped. 8 MB resumable chunks, 3 files in parallel (smallest first), auto-retry with backoff, **resume after reload** (queue kept in IndexedDB), screen wake lock. Bytes sniffed server-side; max 10 GB (configurable). |
| Integrity | An upload is "done" only after Drive's size and MD5 **and** the server's SHA-256 match what the browser declared. Downloads are byte-for-byte originals. |
| Processing | EXIF capture time, camera, GPS (photos); creation time, duration, GPS (videos, via ffprobe). 400 px thumbnails and 1600 px previews (WebP); HEIC via libvips or `heic-convert`; ffmpeg poster frames for videos. |
| Gallery | Day-by-day timeline across all uploaders, virtualised grid (react-virtuoso, cursor paging), filters for uploader / person / type / day, multi-select download / delete / set cover. Full-screen viewer with swipe, keyboard arrows, zoom, info panel, face boxes, instant playback from a small 720p H.264 copy made on upload (originals stay in Drive for download). |
| Faces | Server-side InsightFace `buffalo_l` (SCRFD-10GF detection, ArcFace R50 512-d) on ONNX Runtime, for photos and videos (2 fps sampling, ByteTrack plus appearance matching for camera movement, one embedding per person per video; video faces barely shift a person's average). Postgres + pgvector with an HNSW cosine index. A face joins the closest person at similarity 0.5 (or 0.4 when clearly closest); clear faces left over are clustered (average linkage) and become a person once seen in 2 photos, so partial or tiny faces never start one. Rename, merge (permanent), split, "not a face", "This is me", "Find photos of me" from a selfie, per-member opt-out. Faces never leave their trip. Thresholds are in `server/faceConfig.js` and need tuning on real data. |
| Download | Single originals with Range support (resume / seek), streamed zips (no temp file) for a selection, a day, a person, "photos of me", or the whole trip. |
| Owner admin | Drive status / connect / reconnect, storage used (warns at 90%), per-trip sizes, who may create trips, nightly DB backup to `Tripics/_backups/` at 03:00 IST (keeps 14) plus "back up now", health (uptime, disk, queue, failed items). |
| Security | CSP, HSTS (behind HTTPS), nosniff, frame-deny, CSRF (same-origin check + required header), rate limits (20 auth / IP / 10 min, 600 API / user / min), Drive files never shared publicly — all bytes proxied after a role check. Non-members get 404s. |
| PWA | Installable (manifest + service worker), mobile-first from 360 px, light and dark themes. |

Not in v1, as the PRD says: map view, likes/comments, video transcoding. (Faces in videos were added after v1.)

## Run it locally (no Google needed)

Dev mode signs you in with any email and stores files on local disk instead of Drive.

```powershell
npm install
npm --prefix client install
npm run models   # about 280 MB; without it the app runs with face grouping off
npm run build
npm start
```

Open http://localhost:3000. With no `.env`, the owner is `owner@example.com`. Sign in with that email to get owner powers. Use any other email to act as a friend: open an invite link in a private window.

For hot-reload while editing the UI, run `npm run dev` (API on :3000) and `npm run dev:client` (Vite on :5173, proxies to the API).

Tests (API + every role, uploads, verification, faces, downloads). The face model tests also need `npm run models` and `FACE_SAMPLES` (one folder of photos per person):

```powershell
npm test
```

## Face models and storage

- **Licence:** InsightFace's pretrained `buffalo_l` models are for non-commercial research use only. They are not committed to this repo. Check the licence before any public or commercial use.
- **Database:** face data is in Postgres. With `DATABASE_URL` unset, an embedded Postgres (PGlite) is kept in `DATA_DIR/pgfaces`.
- **On the VM:** run `docker compose run --rm app node scripts/get-models.mjs` once, after `mkdir models && sudo chown 1000:1000 models`.
- **Restore:** face names and merges are backed up as `faces-YYYYMMDD.json.gz`. Put one at `data/db/faces-restore.json.gz` and restart.

## Production setup

### 1. Google Cloud (one project)

1. Create a project, enable the **Google Drive API**.
2. OAuth consent screen: External, app name *Tripics*, support email, privacy policy URL `https://<domain>/privacy` (the app serves this page).
3. Scopes: `openid`, `email`, `profile`, and `https://www.googleapis.com/auth/drive.file`.
4. Create an OAuth client of type **Web application**. Redirect URI: `https://<domain>/auth/google/callback`.
5. Set publishing status to **In production**. In *Testing*, refresh tokens expire after 7 days and Drive would disconnect weekly. If that happens anyway, the owner sees a red "Reconnect Drive" banner; reconnecting is one click.

### 2. Oracle Cloud Always Free VM

- Home region Mumbai or Hyderabad. Ampere A1 (2 OCPU, 12 GB) with Ubuntu 24.04, 100 GB block volume. Upgrade the account to Pay-As-You-Go (idle instances aren't reclaimed) with a USD 1 budget alert.
- Firewall: only 22, 80, 443 (both the VCN security list and `ufw`). SSH keys only. `sudo apt install unattended-upgrades docker.io docker-compose-v2`.
- Free domain: create a DuckDNS subdomain pointing at the VM's public IP.

### 3. Deploy

1. Push this repo to GitHub. The workflow in `.github/workflows/build.yml` runs the tests and pushes an arm64 image to GHCR.
2. On the VM, put `docker-compose.yml`, `Caddyfile` and a filled-in `.env` (from `.env.example`) in one folder, set `TRIPICS_IMAGE=ghcr.io/<you>/tripics:latest`, then run:

   ```sh
   docker compose pull && docker compose up -d
   ```

3. Open `https://<domain>`, sign in with `OWNER_EMAIL`, go to **Settings → Connect Google Drive**.

Caddy gets the HTTPS certificate automatically. Docker restarts the app on crash and health-checks `/healthz` every minute. Migrations run on start.

### Backups and restore drill

- Nightly at 03:00 IST the SQLite database is snapshotted (`VACUUM INTO`) to `Tripics/_backups/tripics-YYYYMMDD.db` in Drive; the latest 14 are kept. Originals are already in Drive.
- **Restore** (do this once before the first real trip): on a fresh VM, download the latest backup from Drive into `data/db/tripics.db`, start the stack, then sign in as the owner. On start the server notices missing thumbnails and rebuilds them from the Drive originals. Progress shows as "Processing queue" in Settings → Health.

## How it's built

```
client/   React 18 + Vite, React Router, TanStack Query, react-virtuoso
  src/lib/uploader.js     resumable chunked uploader (hash-wasm SHA-256, IndexedDB queue)
  server/   Node 22, Express 5, SQLite (node:sqlite, WAL), sharp, exifr, archiver, heic-convert, ffmpeg
  storage/drive.js        Drive resumable uploads, Range downloads, backoff on 403/429/5xx
  storage/local.js        same interface on local disk (dev mode, tests)
  faces.js                grouping, merges, selfie search (faceDb.js: Postgres)
  vision/                 SCRFD, alignment, ArcFace, ByteTrack, video best-shot
  processing.js           verification, metadata, thumbnails, recovery on start
```

**Flow:** browser → server (role check) → Drive. Uploads stream through in 8 MB chunks. The server keeps each Drive session URI and the last confirmed byte, so a client can resume after a dropped connection or a server restart. Thumbnails are served from server disk so browsing never waits on Drive.

### Differences from the PRD

- **SQLite driver:** uses Node's built-in `node:sqlite` instead of `better-sqlite3`. Same engine and WAL mode, with no native build step. Needs Node ≥ 22.13.
- **Drive client:** talks to the Drive REST API through `fetch` with `google-auth-library` for tokens, instead of the full `googleapis` package. That gives direct control of resumable `Content-Range` uploads and is much smaller.
- **Faces:** detected on the server, not in the browser, and stored in Postgres beside the SQLite database.
- **Extra tables:** `sessions` (needed for "sign out everyone"), `settings`, `backups`.
- **Invite links** are shown once when created, since only the hash is stored. The admin's browser remembers the latest link, and "Reset link" issues a fresh one.
- **Face opt-out without a claimed person:** nothing can be deleted, because the app doesn't know which faces are yours. The UI asks you to claim yourself first.

### Still to verify (PRD milestone M1)

These need your real Google project and can't be checked in dev mode:

- that the OAuth app publishes to *In production* with `drive.file` without a review, and the refresh token still works after 8 days;
- a 3 GB upload over mobile data through Drive with a forced disconnect;
- whether browsers can upload straight to the Drive session URI. Tripics uses the server proxy, which the PRD names as the default.

