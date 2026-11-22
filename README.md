# Attendance

Attendance contains a web application, an API, and a Windows agent that collects fingerprint-device punches.

## Project layout

```text
Attendance project/
├── apps/
│   ├── api/                 Express API, Prisma schema/migrations, and API tests
│   └── web/                 React/Vite administration interface
├── agents/
│   └── attendance-agent/    Windows device collector, installer, and service tests
├── deploy/
│   ├── compose.dev.yaml     Local Docker development stack
│   ├── compose.prod.yaml    Production Docker stack
│   └── nginx/               Host Nginx configurations
├── docs/                    Project change history and supporting notes
├── .github/workflows/       Deployment automation
└── package.json             Root commands for the API and web app
```

The API and web app are separate Node projects with their own package manifests, lockfiles, environment templates, and Docker build contexts. The agent is a separate Python/Windows service project. Keep each component's dependencies and settings with that component.

## Getting started

Use Node 24. Install dependencies separately:

```sh
npm --prefix apps/api ci
npm --prefix apps/web ci --ignore-scripts
```

The API's `npm run env:init` creates local environment files from its templates without overwriting existing files. Keep real `.env` files and `agents/attendance-agent/config.json` private; they contain local settings and branch credentials.

## Root commands

```sh
npm run dev:frontend
npm run dev:backend
npm run typecheck
npm run build
npm test
```

The development Docker stack is in `deploy/compose.dev.yaml`; production is in `deploy/compose.prod.yaml`. Their component-specific configuration and data volumes are separate. Read the component guides before deployment or database maintenance:

- [API guide](apps/api/README.md)
- [Attendance agent guide](agents/attendance-agent/README.md)
- [Change history](docs/MODIFICATION_HISTORY.md)

The agent saves punches to a local SQLite outbox before upload. It sends queued records to the API and marks them sent only after the API confirms the database commit.
