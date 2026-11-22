# Attendance API and independent web application

Attendance has its own Express/SQLite API, React web application, Docker images and data volume. Administrators sign in with a phone number and password against Attendance's own `Admin` table; no external identity provider is involved. Only **ACTIVE** administrator accounts can read or export records.

## Applications

- `apps/api/` — this project; Node 24, Express 5, Prisma 7, SQLite.
- `apps/web/` — independent Arabic RTL React/Vite application.
- `agents/attendance-agent/` — branch fingerprint collector; its bearer-token ingestion contract sends device-local punches and employee names.

## Authentication

1. The web application posts the phone number and password to `POST /api/v1/auth/login`.
2. The API verifies the password against the stored scrypt hash and rejects missing, wrong or non-ACTIVE accounts with 401.
3. On success it creates an `AdminSession` row holding only the SHA-256 hash of a random 32-byte token, and returns `{ok, accessToken, expiresAt, admin}`.
4. The browser keeps the token in memory and sends it as `Authorization: Bearer <token>` on every protected request. No cookie is issued.
5. Each protected request looks up the session hash, checks the 8-hour expiry and re-reads the account, so deleting or deactivating an administrator denies access immediately.
6. `POST /api/v1/auth/logout` deletes the current session row.

Sessions last 8 hours (`ADMIN_SESSION_TTL_MS`); there is no refresh token. Reloading the page discards the in-memory token and requires signing in again. Passwords are never returned by any endpoint.

Browser requests are limited to the exact configured `FRONTEND_URL` origin. Any other `Origin` is rejected with 403, and CORS preflight accepts only the methods mounted on that route and the `Accept`, `Content-Type` and `Authorization` headers. Human-facing responses are `no-store` and carry the usual security headers; production adds HSTS.

## Environment separation

The API and web application each have their own `.env.development`, `.env.production` and `.env.example`. They do **not** share env files. Run API `npm run env:init` if the real env files do not exist; it copies the templates without overwriting existing files. API `.env.production.example` supplies the separate production template.

| Component | Development | Production |
|---|---|---|
| API | Node native env-file loading via npm scripts | `deploy/.env.production` via Compose `env_file` |
| Web | Vite development mode | Vite production build mode |
| API origin | `http://localhost:8000` | `https://attend-api.alosratraining.online` |
| Web origin | `http://localhost:5174` | `https://attend.alosratraining.online` |
| SQLite | Local `prisma/local.db` | Named volume `/data/attendance.db` |

Required API variables are documented in `.env.example`: `NODE_ENV`, `HOST`, `PORT`, `DATABASE_URL`, `FRONTEND_URL`, `API_BASE_URL`. `FRONTEND_HTTP_PORT` controls the frontend's loopback publication in Compose. Production API port is `1010`; frontend container is published on loopback port `1011` by default in the environment file.

Configuration validation fails closed if required values are missing or public production URLs are insecure/local. Production web builds reject insecure/local API URLs. Real env files are ignored by Git and excluded from API image builds. Frontend variables are public build-time configuration, never secrets.

Use `.env.example` to create missing files, and restrict env file permissions (`chmod 600` on Linux).

## Local development

Prerequisites: Node 24 and npm. No VPS and no other application are required.

1. From `apps/api/`:

```sh
npm ci
npm run db:migrate
npm start
```

`npm start` builds and loads `.env.development`. Database migration/provisioning scripts also load the local API environment; Prisma's CLI does not automatically read env files itself. Migrations are additive, but review/back up existing databases before applying them. Do not run reset or seed against an existing user database.

2. Create the first administrator with `npm run db:create-admin` (or `npm run db:provision` for a branch plus its agent configuration). New accounts are ACTIVE immediately; there is no approval step and no seeded password.

3. From `apps/web/`:

```sh
npm ci --ignore-scripts
npm run dev
```

Open the Attendance web origin configured in its env file and sign in with your own ACTIVE administrator account.

Use different Vite ports if you run other applications locally. Open all local browser URLs using `localhost` consistently; mixing `localhost` and `127.0.0.1` changes the Origin and breaks the origin guard. Changing environments requires no source changes; use the corresponding npm script/build mode. Backend npm scripts treat the selected env file as authoritative over inherited shell settings and require its `NODE_ENV` to match the selected mode. Compose supplies the production environment directly. `npm run typecheck` and `npm run build` are available in both Attendance projects.

### Prepared local Docker setup

`deploy/compose.dev.yaml` manages Attendance's API, gateway and frontend only. The gateway is an unprivileged Nginx container that shares its network namespace with the API, so the API stays reachable on loopback without publishing its own port. The `attendance-dev-data` volume must already exist; it is declared external.

From the Attendance project root, with Docker Desktop running:

```sh
docker compose --env-file "apps/api/.env.docker.development" --env-file "apps/web/.env.development" -f deploy/compose.dev.yaml build api migrate web
docker compose --env-file "apps/api/.env.docker.development" --env-file "apps/web/.env.development" -f deploy/compose.dev.yaml up -d --no-deps --wait gateway api web
docker compose --env-file "apps/api/.env.docker.development" --env-file "apps/web/.env.development" -f deploy/compose.dev.yaml ps
```

Attendance API is published only on `localhost:8000` and the frontend on `localhost:5174`. The frontend uses the Dockerfile's separate Vite development target; production builds still reject local API URLs. Stop any host Vite server using the same frontend port before starting its container.

The separate `attendance-dev-data` volume holds a copy of the local SQLite database. The `migrate` service applies the schema with `prisma db push` to that copy; `up --no-deps` does not run migrations. Neither the original SQLite database nor the production Attendance volume is mounted. Never copy local environment or backup files into production.

Stop only Attendance with `docker compose --env-file "apps/api/.env.docker.development" --env-file "apps/web/.env.development" -f deploy/compose.dev.yaml stop api gateway web` from the project root. Do not use `--remove-orphans` or remove volumes.

## Independent production deployment

Keep `apps/`, `agents/`, and `deploy/` together on the VPS. DNS A records for both `attend` and `attend-api` must point to `162.35.161.47`.

1. Fill `deploy/.env.production`:

```dotenv
NODE_ENV=production
HOST=0.0.0.0
PORT=1010
FRONTEND_HTTP_PORT=1011
DATABASE_URL=file:/data/attendance.db
FRONTEND_URL=https://attend.alosratraining.online
API_BASE_URL=https://attend-api.alosratraining.online
```

The application listens on all **container** interfaces, but Compose publishes it only on `127.0.0.1:1010`; this is not a public port. Do not use `HOST=127.0.0.1` inside the container, which would make the published port unreachable.

2. The frontend receives its API URL as a build argument: Compose passes `VITE_API_BASE_URL: ${API_BASE_URL}` from `deploy/.env.production` into the web image's build stage. No `apps/web/.env.production` file is needed on the server; that file is only for local Vite builds. Rebuild the frontend whenever `API_BASE_URL` changes.
3. From the `deploy/` folder:

```sh
docker compose --env-file .env.production -f compose.prod.yaml config --quiet
docker compose --env-file .env.production -f compose.prod.yaml build
docker compose --env-file .env.production -f compose.prod.yaml up -d
docker compose --env-file .env.production -f compose.prod.yaml ps
docker compose --env-file .env.production -f compose.prod.yaml logs --tail=100 api
```

The one-shot SQLite migration gates the API. The frontend is a separate non-root static web container with one Nginx worker. Keep exactly one API replica. The existing `attendance_attendance-data` volume is retained. Before reusing a volume, verify its directory, database and journal/WAL files are writable by UID/GID 1000; image-layer ownership does not repair an existing root-owned volume. Do not repair ownership or modify the live database without a backup and operator approval.

Clear inherited `PORT` and `FRONTEND_HTTP_PORT` before every Compose command: exported shell variables override Compose interpolation but not the container's env file, which can otherwise map the wrong port. Render Nginx using the same production port values.

The optional `provision` service (`--profile tools`) creates a branch and writes its token into a bind-mounted `agents/attendance-agent` folder; set `AGENT_DIR` if the agent source is not at `../agents/attendance-agent`.

### Attendance-only Nginx and Let's Encrypt

These are templates/instructions, **not an executed VPS change**. A host-level Nginx already owning ports 80/443 must include these Attendance server blocks. If another application's container owns those ports directly, the shared reverse-proxy arrangement needs review before installation; do not stop it or change its existing service automatically. Inspect existing configurations first: duplicate Attendance `server_name` entries must be resolved by the operator, never by replacing unrelated files.

1. Create `/var/www/attendance-acme`, install `deploy/nginx/attendance-http.conf` as a **new Attendance-only** enabled site, validate with `sudo nginx -t`, then reload Nginx. Port 80 must be reachable for the challenge.
2. Obtain a distinct managed certificate:

```sh
sudo certbot certonly --webroot -w /var/www/attendance-acme \
  --cert-name attendance \
  -d attend.alosratraining.online -d attend-api.alosratraining.online
```

3. Render only the two intended placeholders, preserving Nginx's `$host`, `$uri` and other variables:

```sh
PORT=1010 FRONTEND_HTTP_PORT=1011 \
  envsubst '${PORT} ${FRONTEND_HTTP_PORT}' \
  < deploy/nginx/attendance-https.conf.template > deploy/nginx/attendance-https.conf
```

4. Replace **only the newly installed Attendance bootstrap site** with this rendered HTTPS site. Validate `sudo nginx -t` before reload. The frontend and API have separate HTTPS server blocks; the API proxies to `http://127.0.0.1:1010`.
5. Confirm Certbot's renewal timer is enabled, run `sudo certbot renew --dry-run`, and arrange a validated Nginx reload hook after successful renewal. Keep the HTTP challenge locations installed.

Do not disable certificate checks to work around a bad certificate. Do not publish API/SQLite ports on `0.0.0.0`. CORS permits only the exact configured frontend origin; arbitrary origins are rejected. Bearer tokens must travel only over the HTTPS API host.

### Updates, maintenance and backups

```sh
docker compose --env-file .env.production up -d --build
docker compose --env-file .env.production restart api
docker compose --env-file .env.production logs -f api
```

These commands operate on the `attendance` Compose project only. Stopping it with `docker compose --env-file .env.production down` retains the volume. Never add `--volumes` unless intentionally deleting all Attendance data after a backup and explicit approval.

Back up SQLite consistently while the API is stopped, including any WAL state, or use SQLite's online backup facility. Verify restore procedures on a separate temporary volume; never reset the live volume to test restores. Keep env files and any generated branch tokens in a separate encrypted secret backup.

## Endpoint contract

| Endpoint | Protection | Result |
|---|---|---|
| `GET /health/live` | Public probe | Process liveness, no records |
| `GET /health/ready` | Public probe | SQLite readiness; 503 if unavailable |
| `POST /api/v1/attendance/ingest` | Branch bearer token | `{ok,accepted,duplicates}` after commit |
| `POST /api/v1/auth/login` | Public; phone + password | Bearer access token, expiry and administrator profile |
| `GET /api/v1/auth/session` | Administrator bearer token | Current administrator profile |
| `POST /api/v1/auth/logout` | Administrator bearer token | Revokes the current session |
| `GET /api/v1/attendance/records?limit=50` | Administrator bearer token | Latest records and latest local date, both scoped to the optional filters |
| `GET /api/v1/attendance/records/export` | Administrator bearer token | Streamed UTF-8 BOM CSV of every record matching the optional filters |
| `GET /api/v1/attendance/employees` | Administrator bearer token | Named employees with record counts and latest local date |
| `GET /api/v1/attendance/employees/unassigned` | Administrator bearer token | Employee ids present in attendance with no assigned name |
| `PUT /api/v1/attendance/employees` | Administrator + exact Origin | Creates or renames a company-wide employee name |
| `DELETE /api/v1/attendance/employees?employeeId=...` | Administrator + exact Origin | Removes a name while retaining attendance history |
| `GET /api/v1/attendance/branches` | Administrator bearer token | Branches with device and record counts |
| `POST /api/v1/attendance/branches` | Administrator + exact Origin | Creates a branch; returns the API token once unless one is supplied |
| `GET /api/v1/attendance/branches/:branchId/shifts` | Administrator bearer token | Configured branch shift boundaries |
| `PUT /api/v1/attendance/branches/:branchId/shifts` | Administrator + exact Origin | Updates the three configurable branch shifts |
| `PUT /api/v1/attendance/branches/:branchId/employee-shifts` | Administrator + exact Origin | Assigns or clears an employee's expected shift |
| `GET /api/v1/attendance/branches/:branchId/statistics` | Administrator bearer token | Current branch attendance statistics |
| `DELETE /api/v1/attendance/branches/:branchId` | Administrator + exact Origin | Deletes an empty branch with no admin/device references |
| `GET /api/v1/attendance/branches/:branchId/devices` | Administrator bearer token | Branch devices with record counts |
| `POST /api/v1/attendance/branches/:branchId/devices` | Administrator + exact Origin | Registers a device |
| `PUT /api/v1/attendance/branches/:branchId/devices/:deviceId/api-token` | Administrator + exact Origin | Rotates the branch device's upload token and returns it once |
| `DELETE /api/v1/attendance/branches/:branchId/devices/:deviceId` | Administrator + exact Origin | Deletes a device with no attendance history |
| `GET /api/v1/attendance/admins` | Administrator bearer token | Administrator profiles with branch names |
| `POST /api/v1/attendance/admins` | Administrator + exact Origin | Creates an immediately ACTIVE administrator |
| `DELETE /api/v1/attendance/admins/:adminId` | Administrator + exact Origin | Deletes another administrator and revokes their sessions |

Every ACTIVE administrator has full authority; there are no roles or per-endpoint permission tiers.

Branch and device ids are 1-64 characters from `A-Z a-z 0-9 _ -`, starting with a letter or digit. Branch tokens are stored only as SHA-256 hashes; a generated token is returned once when created or rotated. Rotation immediately invalidates the previous token, so update the agent configuration on the branch PC with the new token. Pending punches remain in the agent's local outbox until its configuration is updated and uploads resume. Deletion never removes attendance history: devices with records and branches with devices return 409, as do branches referenced by administrators.

Administrator creation requires a name, an 11-digit phone number starting with `0`, and an 8-128 character password; email, gender and branch are optional and branch assignment requires an existing branch. New accounts are ACTIVE immediately, so no approval step exists. Passwords are hashed with scrypt and never returned; a duplicate phone or email gives 409 and an unknown branch gives 404. Deletion refuses the signed-in account with 409 and removes the deleted account's sessions.

Employee names are company-wide and keyed by the exact trimmed employee id (1-128 characters without control characters); ids may contain Arabic, spaces or slashes. Device packets may include a nullable `employeeName`; normalized daily attendance snapshots that name so removing a later directory mapping does not rewrite historical reports. `PUT /employees` remains an administrative name mapping and returns 201 for a new name or 200 for a rename.

The agent attendance record contract is strict: each record contains `recordKey`, `branchId`, `deviceId`, `deviceRecordUid`, `employeeId`, nullable `employeeName`, `occurredAtLocal`, and `punch` (`0` for Clock In or `1` for Clock Out). Raw device `status`, `timeZone`, and `occurredAtUtc` are not accepted. The server stores raw events, normalizes one `DailyAttendance` row per employee/date/shift, and updates the branch statistics snapshot after the same transaction. Branches default to `01:00–09:00`, `09:00–17:00`, and `17:00–01:00`; each branch can edit those boundaries, and an employee's expected shift assignment is nullable.

Record limits are integers from 1 to 500. `from`, `branchId` and `employeeId` are optional on both record endpoints, combine with AND, and unknown or duplicated query parameters are rejected. `from` is a real calendar date in `YYYY-MM-DD` format compared to stored device-local dates, not the browser or server timezone; `branchId` follows the branch identifier format; `employeeId` is an exact match on a trimmed 1-128 character string without control characters. `latestDate` is the maximum local date among the filtered records. Export ignores `limit`, streams every matching record, and names the file `attendance-<from|all>-<branchId>-<employeeId>.csv` using identifier-safe characters only. No matching records gives 404 on export and an empty list on the table. CSV values are quoted/escaped and spreadsheet-formula inputs neutralized. Authentication/data responses are not cached.

## Verification checklist

- Sign-in with a correct password, a wrong password, an unknown phone and a non-ACTIVE account; logout; an expired or revoked token.
- List 25/50/100, empty database, refresh, invalid dates/limits, CSV from selected date and a date with no records.
- Filter the table and the CSV by date, branch and employee id separately and combined; an unknown branch or employee gives an empty table and a 404 export; clearing the filters restores every record.
- Assign, rename and remove an employee name; records show the name with the id, unnamed records show `غير مسمّى`, and the CSV includes the name column. Removing a name leaves attendance history intact.
- Ingestion bearer auth, duplicate ACKs and health probes unchanged.
- A request from a foreign `Origin` and a disallowed CORS preflight are denied.
- Production frontend build rejects local/insecure API URL.
- DNS resolves both names; TLS certificate matches each hostname; API readiness succeeds.
- Browser HTTPS frontend reaches the HTTPS API; CORS accepts only the frontend origin.
- Internal ports are loopback only; restarts retain data.

A successful build is not proof of production deployment. Production verification requires the VPS configuration and certificates to be installed. Do not report those checks complete based on local tests alone.
