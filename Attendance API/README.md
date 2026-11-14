# Attendance API and independent web application

Attendance has its own Express/SQLite API, React web application, Docker images and data volume. Company Training is the central OIDC identity provider; Attendance stores neither passwords nor a second users database. Only active **ADMIN** accounts with the required Attendance permission can read/export records.

## Applications

- `Attedance API/` — this project; Node 24, Express 5, Prisma 7, SQLite.
- `../Attendance web/` — independent Arabic RTL React/Vite application.
- `../Attendance service/` — branch fingerprint collectors; their bearer-token ingestion contract is unchanged.
- Company Training — a separately deployed identity provider. Its Docker/Nginx configuration is not part of this deployment.

## Authentication

1. The browser requests the Attendance session, including credentials.
2. Without a session, Attendance shows its own Arabic HR/admin login page. Selecting company sign-in navigates to the existing API login endpoint; Attendance does not collect passwords. An expired session during dashboard use still initiates the provider round trip automatically.
3. The API creates a one-use transaction (state, nonce, PKCE S256) and redirects to the provider.
4. Company Training reuses its existing sign-in page and users. An existing valid Training token can continue the interaction without another password prompt.
5. The provider returns a code to the **API** callback. The API verifies the transaction and exchanges the code as a confidential client.
6. The API verifies issuer, signature, audience, nonce and the current account/permissions, then establishes an HttpOnly session cookie and returns to the web application.
7. Protected requests re-check the account through provider userinfo. Removing ADMIN or suspending the account therefore denies access without waiting for a copied role to expire.

There is no separate configurable Attendance session duration and no refresh-token grant. The cookie is a browser-session cookie; its server-side validity cannot exceed the provider access-token expiry. Once expired, another authorization round trip is required. Automatic return depends on a valid provider login/session. Closing a browser is not a guaranteed logout because browsers may restore session cookies.

Production cookies are host-only `__Host-` cookies with Secure, HttpOnly, SameSite=Lax and Path=/; localhost development uses a non-Secure cookie. Attendance token material is encrypted at rest with `SESSION_ENCRYPTION_KEY`. Keep this key stable across restarts; rotating it invalidates existing sessions. Never put these secrets in frontend variables.

## Environment separation

The API and web application each have their own `.env.development`, `.env.production` and `.env.example`. They do **not** share env files. Run API `npm run env:init` if the real env files do not exist; it generates development-only secrets without overwriting existing files. API `.env.production.example` supplies the separate production template.

| Component | Development | Production |
|---|---|---|
| API | Node native env-file loading via npm scripts | `.env.production` via production script or Compose `env_file` |
| Web | Vite development mode | Vite production build mode |
| API origin | `http://localhost:8000` | `https://attend-api.alosratraining.online` |
| Web origin | `http://localhost:5174` | `https://attend.alosratraining.online` |
| Provider | Local Company Training API | Actual Company Training public OIDC issuer |
| SQLite | Local `prisma/local.db` | Named volume `/data/attendance.db` |

Required API variables are documented in `.env.example`: `NODE_ENV`, `HOST`, `PORT`, `DATABASE_URL`, `FRONTEND_URL`, `API_BASE_URL`, `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `SESSION_ENCRYPTION_KEY`. `FRONTEND_HTTP_PORT` controls the frontend's loopback publication in Compose. Production API port is `1010`; frontend container is published on loopback port `1011` by default in the environment file.

The production issuer and client secret must be configured before the API can start. The actual Training production issuer has deliberately **not** been guessed. Configuration validation fails closed if required values are missing or public production URLs are insecure/local. Production web builds reject insecure/local API URLs. Real env files are ignored by Git and excluded from API image builds. Frontend variables are public build-time configuration, never secrets.

Use `.env.example` to create missing files. Never copy local secrets into production. Generate a separate random client secret and encryption key for production, transmit the client secret securely to the provider configuration, and restrict env file permissions (`chmod 600` on Linux).

## Local development

Prerequisites: Node 24 and npm; a locally configured Company Training database/backend/frontend. No VPS is required.

1. Complete the additive Company Training OIDC setup described below and apply its migration yourself against the intended local database.
2. Set Training's frontend base URL to its real local origin (normally `http://localhost:5173`). Set its issuer to `http://localhost:4000/api/v1/oidc`. Register Attendance callback `http://localhost:8000/api/v1/auth/callback` and logout return `http://localhost:5174/?loggedOut=1`.
3. Use the **same development-only** client secret on Training and Attendance. Preserve the independently generated Attendance encryption key.
4. In `Attedance API/`:

```sh
npm ci
npm run db:migrate
npm start
```

`npm start` builds and loads `.env.development`. Database migration/provisioning scripts also load the local API environment; Prisma's CLI does not automatically read env files itself. Migrations are additive, but review/back up existing databases before applying them. Do not run reset or seed against an existing user database.

5. In `Attendance web/`:

```sh
npm ci --ignore-scripts
npm run dev
```

6. Run Company Training's local backend and frontend separately, then open the Attendance web origin configured in its env file. Sign in with your own active ADMIN account. No seed credentials or passwords are assumed.

Use different Vite ports for the two applications. Open all local browser URLs using `localhost` consistently; mixing `localhost` and `127.0.0.1` changes the cookie site and Origin, breaking credentialed requests. Changing environments requires no source changes; use the corresponding npm script/build mode. Backend npm scripts treat the selected env file as authoritative over inherited shell settings and require its `NODE_ENV` to match the selected mode. Compose supplies the production environment directly. `npm run typecheck` and `npm run build` are available in both Attendance projects.

### Prepared local Docker setup

`../compose.dev.yaml` manages only Attendance's API, gateway and frontend. It requires the existing local OIDC Training API/web and PostgreSQL containers to be running, the `company-training_app` network, and the prepared `attendance-dev-data` volume. Training remains outside Attendance's rebuild/start commands; ask for approval before starting or changing Training containers.

From the Attendance project root, with Docker Desktop running:

```sh
unset PORT DEV_TRAINING_API_PORT VITE_DEV_PORT
docker compose --env-file "Attedance API/.env.docker.development" --env-file "Attendance web/.env.development" -f compose.dev.yaml build api migrate web
docker compose --env-file "Attedance API/.env.docker.development" --env-file "Attendance web/.env.development" -f compose.dev.yaml up -d --no-deps --wait gateway api web
docker compose --env-file "Attedance API/.env.docker.development" --env-file "Attendance web/.env.development" -f compose.dev.yaml ps
```

Attendance API is published only on `localhost:8000` and the frontend on `localhost:5174`. The frontend uses the Dockerfile's separate Vite development target; production builds still reject local API URLs. Stop any host Vite server using the same frontend port before starting its container. Training OIDC API remains on `localhost:4000`, and its web application on `localhost:8091`. A local gateway gives Attendance the loopback provider access its development environment requires; no Docker Desktop host-networking setting or application URL rewrite is needed.

The separate `attendance-dev-data` volume contains a consistent copy of the local SQLite database, with migrations already applied to that copy. The rebuild command builds the one-shot migration image but `up --no-deps` does not run migrations. Neither the original SQLite database nor the production Attendance volume is mounted. A new database copy requires separately reviewed migrations before starting the API. The approved Training OIDC migration was applied to the local Training PostgreSQL database after a private backup; Attendance never runs Training migrations. Never copy local environment or backup files into production.

Stop only Attendance with `docker compose --env-file "Attedance API/.env.docker.development" --env-file "Attendance web/.env.development" -f compose.dev.yaml stop api gateway web` from the project root. Do not use `--remove-orphans` or remove volumes: existing Training containers share the historical development project label but are no longer managed by this file.

## Minimal Company Training setup

The integration adds an optional OIDC module mounted at `/api/v1/oidc`, a persistent `OidcModel` table/migration, a key-generation script and an interaction mode in the existing sign-in page. Normal JWT sign-in remains unchanged when OIDC is disabled. No Company Training Docker service or Nginx file is changed.

Configure these provider-only environment variables using the generated secret file; none belongs in Attendance's frontend:

- `OIDC_ISSUER`: externally reachable issuer ending in `/api/v1/oidc`.
- `OIDC_JWKS`: private RSA signing JWKS JSON. Never expose private keys; public JWKS is served by the provider.
- `OIDC_COOKIE_KEYS`: JSON array of strong cookie-signing keys.
- `OIDC_ATTENDANCE_CLIENT_SECRET`: matches Attendance's `OIDC_CLIENT_SECRET` in that environment.
- `OIDC_ATTENDANCE_REDIRECT_URIS`: JSON array of exact API callback URLs.
- `OIDC_ATTENDANCE_POST_LOGOUT_URIS`: JSON array of exact frontend logout return URLs.

Use separate local and production key files, clients/secrets and redirect URLs. Do not append both local and production callbacks to a production client. Existing Training deployment already passes its env file into its API; supply the optional OIDC values through that existing mechanism when you explicitly deploy the additive provider update. Apply the included OIDC migration manually through your normal database process. Attendance itself never runs a Training migration.

The provider requires Node 22.12+ (Node 24 recommended); the existing Training Node 22 image definition is left unchanged. Its current runtime must meet that minimum when rebuilt. Register scopes `openid profile attendance`, client `attendance`, `client_secret_basic`, Authorization Code and mandatory S256 PKCE. No refresh-token grant is enabled. Provider token/session lifetimes use the provider defaults; Attendance adds no configurable session duration.

For a new local installation, run these commands from the **Training backend** folder:

```sh
npm run oidc:keys -- --output .env.oidc.development --development \
  --redirect-uri http://localhost:8000/api/v1/auth/callback \
  --post-logout-uri 'http://localhost:5174/?loggedOut=1'
```

The generator creates a new file exclusively and never overwrites an existing one. It uses the existing local Training frontend setting, generates private RSA signing keys, cookie keys and a development-only client secret, and prints no secrets. If the key file already exists, reuse it rather than regenerating unnecessarily. Copy only `OIDC_ATTENDANCE_CLIENT_SECRET` into Attendance's local `OIDC_CLIENT_SECRET`, preserving its encryption key.

For a new installation, review `backend/prisma/migrations/20261102120000_add_oidc_models/migration.sql` and apply it against the intended local Training database using your normal migration process. The prepared Docker development database already has this migration; the production database has not been migrated. After your migration, start Training yourself:

```sh
npm run dev:oidc
```

This loads the existing `.env` plus the separate `.env.oidc.development`; the ordinary `npm run dev` remains unchanged. Run the Training frontend normally on its existing port, and Attendance using the local commands above.

For production, use the same generator with `--output .env.oidc.production`, **without** `--development`, and pass `--issuer` with the actual externally served Training issuer. Register only `https://attend-api.alosratraining.online/api/v1/auth/callback` and `https://attend.alosratraining.online/?loggedOut=1`. Keep the generated signing/client secrets separate from development. Supply them through Training's existing deployment environment without changing its Docker or Nginx configuration.

## Independent production deployment

Keep `Attedance API/` and `Attendance web/` as siblings on the VPS. DNS A records for both `attend` and `attend-api` must point to `162.35.161.47`. Do not run any Company Training Compose commands as part of Attendance updates.

1. Complete the provider's production registration and migration through its existing deployment process.
2. Fill API `.env.production` with production issuer/client secret/encryption key and:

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

3. Ensure web `.env.production` contains `VITE_API_BASE_URL=https://attend-api.alosratraining.online`. Rebuild the frontend whenever build-time configuration changes.
4. From the API folder:

```sh
unset PORT FRONTEND_HTTP_PORT
docker compose --env-file .env.production config --quiet
docker compose --env-file .env.production build
docker compose --env-file .env.production up -d
docker compose --env-file .env.production ps
docker compose --env-file .env.production logs --tail=100 api
```

The one-shot SQLite migration gates the API. The frontend is a separate non-root static web container with one Nginx worker. Keep exactly one API replica. The existing `attendance_attendance-data` volume is retained. Before reusing a volume, verify its directory, database and journal/WAL files are writable by UID/GID 1000; image-layer ownership does not repair an existing root-owned volume. Do not repair ownership or modify the live database without a backup and operator approval.

Clear inherited `PORT` and `FRONTEND_HTTP_PORT` before every Compose command: exported shell variables override Compose interpolation but not the container's env file, which can otherwise map the wrong port. Render Nginx using the same production port values.

### Attendance-only Nginx and Let's Encrypt

These are templates/instructions, **not an executed VPS change**. A host-level Nginx already owning ports 80/443 must include these Attendance server blocks. If Company Training's container owns those ports directly, the shared reverse-proxy arrangement needs review before installation; do not stop it or change its existing service automatically. Inspect existing configurations first: duplicate Attendance `server_name` entries must be resolved by the operator, never by replacing unrelated Training files.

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

4. Replace **only the newly installed Attendance bootstrap site** with this rendered HTTPS site. Validate `sudo nginx -t` before reload. The frontend and API have separate HTTPS server blocks; the API proxies to `http://127.0.0.1:1010`. No Training server block is modified.
5. Confirm Certbot's renewal timer is enabled, run `sudo certbot renew --dry-run`, and arrange a validated Nginx reload hook after successful renewal. Keep the HTTP challenge locations installed.

Do not disable certificate checks to work around a bad certificate. Do not publish API/SQLite ports on `0.0.0.0`. CORS is credentialed and permits the exact configured frontend origin; arbitrary origins are rejected. Session cookies must be issued through the HTTPS API host.

### Updates, maintenance and backups

```sh
docker compose --env-file .env.production up -d --build
docker compose --env-file .env.production restart api
docker compose --env-file .env.production logs -f api
```

These commands operate on the `attendance` Compose project only. Stopping it with `docker compose --env-file .env.production down` retains the volume. Never add `--volumes` unless intentionally deleting all Attendance data after a backup and explicit approval.

Back up SQLite consistently while the API is stopped, including any WAL state, or use SQLite's online backup facility. Verify restore procedures on a separate temporary volume; never reset the live volume to test restores. Keep provider keys, Attendance encryption key and env files in a separate encrypted secret backup.

## Endpoint contract

| Endpoint | Protection | Result |
|---|---|---|
| `GET /health/live` | Public probe | Process liveness, no records |
| `GET /health/ready` | Public probe | SQLite readiness; 503 if unavailable |
| `POST /api/v1/attendance/ingest` | Branch bearer token | `{ok,accepted,duplicates}` after commit |
| `GET /api/v1/auth/login` | OIDC entry | Redirects to provider |
| `GET /api/v1/auth/callback` | Bound one-use transaction | Validates code exchange, redirects |
| `GET /api/v1/auth/session` | Attendance cookie | Current ADMIN profile |
| `POST /api/v1/auth/logout` | Cookie + exact Origin | Local logout and provider logout URL |
| `GET /api/v1/attendance/records?limit=50` | ADMIN + `attendance.read` | Latest records, latest local record date |
| `GET /api/v1/attendance/records/export?from=2026-11-01` | ADMIN + `attendance.export` | Streamed UTF-8 BOM CSV, inclusive local calendar date |
| `GET /api/v1/attendance/branches` | ADMIN | Branches with device and record counts |
| `POST /api/v1/attendance/branches` | ADMIN + exact Origin | Creates a branch; returns the API token once unless one is supplied |
| `DELETE /api/v1/attendance/branches/:branchId` | ADMIN + exact Origin | Deletes an empty branch with no admin/account references |
| `GET /api/v1/attendance/branches/:branchId/devices` | ADMIN | Branch devices with record counts |
| `POST /api/v1/attendance/branches/:branchId/devices` | ADMIN + exact Origin | Registers a device |
| `DELETE /api/v1/attendance/branches/:branchId/devices/:deviceId` | ADMIN + exact Origin | Deletes a device with no attendance history |
| `GET /api/v1/attendance/admins` | ADMIN | Administrator profiles with branch names |
| `POST /api/v1/attendance/admins` | ADMIN + exact Origin | Creates an immediately ACTIVE administrator |
| `DELETE /api/v1/attendance/admins/:adminId` | ADMIN + exact Origin | Deletes another administrator and revokes their sessions |

Branch and device ids are 1-64 characters from `A-Z a-z 0-9 _ -`, starting with a letter or digit. Branch tokens are stored only as SHA-256 hashes; a generated token is returned once in the creation response. Deletion never removes attendance history: devices with records and branches with devices return 409, as do branches referenced by administrators.

Administrator creation requires a name, an 11-digit phone number starting with `0`, and an 8-128 character password; email, gender and branch are optional and branch assignment requires an existing branch. New accounts are ACTIVE immediately, so no approval step exists. Passwords are hashed with scrypt and never returned; a duplicate phone or email gives 409 and an unknown branch gives 404. Deletion refuses the signed-in account with 409 and removes the deleted account's sessions.

Record limits are integers from 1 to 500. Export requires a real calendar date in `YYYY-MM-DD` format; dates are compared to stored device-local dates, not the browser or server timezone. No records gives 404. CSV values are quoted/escaped and spreadsheet-formula inputs neutralized. Authentication/data responses are not cached.

## Verification checklist

- Local ADMIN sign-in, existing Training session, expired session, logout and denied non-ADMIN access.
- List 25/50/100, empty database, refresh, invalid dates/limits, CSV from selected date and a date with no records.
- Ingestion bearer auth, duplicate ACKs and health probes unchanged.
- Callback wrong state/issuer/verifier, reused transaction/code and CSRF/logout Origin denied.
- Production frontend build rejects local/insecure API URL.
- DNS resolves both names; TLS certificate matches each hostname; API readiness succeeds.
- Browser HTTPS frontend sends credentialed requests to HTTPS API; CORS accepts only the frontend, session cookies are Secure/HttpOnly.
- Internal ports are loopback only; restarts retain data; Training deployment is untouched.

A successful build is not proof of production deployment. Actual provider login requires your own ADMIN account, and production verification requires the VPS configuration/certificates to be installed. Do not report those checks complete based on local tests alone.
