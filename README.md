# Attendance project

An independent HR/admin attendance application with a React frontend, Express API and branch collection service. Attendance owns its administrator accounts and authentication; no external identity provider is used.

## Structure

```text
Attendance project/
├── package.json                 Root development and verification commands
├── Attendance web/              Independent React/Vite frontend
│   ├── src/                     Arabic HR/admin interface and API client
│   ├── config/                  Environment validation
│   ├── tests/                   Frontend tests
│   └── Dockerfile               Frontend image
├── Attedance API/               Independent Express/TypeScript backend
│   ├── src/                     HTTP routes, authentication and services
│   ├── prisma/                  SQLite schema and additive migrations
│   ├── scripts/                 Environment tooling and backend tests
│   ├── deploy/nginx/            Attendance proxy configurations
│   ├── compose.yaml             Production deployment
│   ├── compose.dev.yaml         Prepared local Docker deployment
│   └── Dockerfile               API and migration images
└── Attendance service/          Python branch collectors and durable outbox
```

Existing directory names are preserved because Docker and collector configuration reference them. Each application retains its own dependencies, environment, build and deployment; the root package adds commands only, not shared runtime dependencies or npm workspaces.

## Setup

Use Node 24. Install dependencies separately when needed:

```sh
npm --prefix "Attedance API" ci
npm --prefix "Attendance web" ci --ignore-scripts
```

The frontend and backend each use their own `.env.development`, `.env.production` and `.env.example`. Environment files, credentials, local databases and generated artifacts are ignored. Never copy development secrets into production or place backend secrets in frontend variables.

## Root commands

```sh
npm run dev:frontend
npm run dev:backend
npm run typecheck
npm run build
npm test
```

`npm run dev` starts only the Attendance frontend. Run backend development separately only when the Docker API is not already using its port. Development frontend is `http://localhost:5174`; development API is `http://localhost:8000`. Use `localhost` consistently in browser URLs.

No database migration, provisioning or server startup runs automatically during project initialization.

## Authentication and deployment

Administrators sign in with a phone number and password stored in Attendance's own database (scrypt hashes). The API issues a random bearer token whose SHA-256 hash is kept in an `AdminSession` row for 8 hours; the browser holds the token in memory and sends it in the `Authorization` header. Only ACTIVE accounts are accepted, and every ACTIVE administrator has full authority. No cookies and no external identity provider are involved.

The prepared Docker development stack uses a separate SQLite copy in the `attendance-dev-data` volume. Production uses independent Attendance images, configuration and storage. Review the component guides before any migration or deployment:

- [API, environment and Docker setup](Attedance%20API/README.md)
- [Branch collection service](Attendance%20service/README.md)

Branch collection remains: collect, persist in the local outbox, send, validate and commit on the server, acknowledge, then mark records as sent. Failed sends remain queued. The branch service's generated `config.json` contains a bearer token and must remain private.
