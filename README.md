# TENDO production workspace and backend

A production-ready TENDO workspace with a browser frontend and a workspace-scoped backend API for real business operations.

## Run the frontend workspace

- Start the static web workspace: `npm start`
- Open `http://localhost:3000` in a modern browser
- If port 3000 is already in use, the server retries the next free port and logs the final URL

## Run the backend API

- Start the API server: `npm run backend`
- Open `http://localhost:3100`
- Health check: `http://localhost:3100/health`
- If 3100 is occupied, the backend automatically retries the next free port and logs the actual listening URL

## Run the full local stack

- Start both the UI and API together: `npm run dev`
- The command launches the static workspace and the backend concurrently so the app can load live workspace data immediately

## Quick validation

- Frontend syntax check: `npm run check`
- Backend syntax check: `npm run backend:check`
- Full project build verification: `npm run build`
- Desktop shell: `npm run desktop`
- Desktop Windows installer build: `npm run desktop:build`

## Environment and data safety

Use a separate development or staging database for integration and cleanup work. Production writes are blocked unless `TENDO_ALLOW_PRODUCTION_WRITE=true` is set explicitly after a verified backup and a clear understanding of the records being modified.

The backend now separates database files by environment:

- Development: `backend/data/tendo.development.db`
- Staging: `backend/data/tendo.staging.db`
- Production: `backend/data/tendo.production.db`

Each record also carries a `data_classification` label (`demo`, `staging`, or `production`) to distinguish demonstration records from genuine business records. The `/health` endpoint reports the active environment and classification so the app does not silently operate against the wrong data set.

## Productionization status

TENDO now contains a working local SaaS scaffold with a browser frontend, authenticated workspace API, SQLite persistence, and production-safety controls. The backend supports workspace-scoped auth, customer, invoice, payment, expense, inventory, and reporting data, while the UI can sign in, sync live data, and persist session state locally for convenience.

The application is still intentionally lightweight and designed for local verification and staging use rather than a full public multi-tenant SaaS deployment. It keeps the current architecture simple: one backend, one primary local database per environment, modular business logic, and secure workspace isolation.

The interface demonstrates invoice and expense workflows, customer synchronization, optional inventory, summary reports, CSV downloads, browser printing/sharing, and Kenyan tax estimates. Tax calculations are informational only; there is no KRA or eTIMS integration.

## Workspace API capabilities

The backend exposes authenticated workspace operations for:

- registration and login
- team-member and administrator access to their assigned workspaces
- workspace listing and updates
- customer create, read, update, delete
- invoice create, read, update, delete
- payment capture against invoices
- expense create, read, update, delete
- inventory create, read, update, delete
- dashboard and summary analytics
- audit logging for workspace actions

The workspace switcher lists workspaces and team accounts available to the signed-in user. Selecting a team account opens the regular team login with that account's email prefilled; a password is still required. Signed-out users can sign in or explicitly create a new team account from the workspace switcher.

The app also includes a staged database backup script and environment-based DB separation for development, staging, and production.

## Desktop installer

The Windows installer includes the workspace API and starts it locally; it does not depend on a separately installed Node.js runtime or a hosted API. Business data and the generated authentication key are stored in the current Windows user's TENDO application-data directory. This standalone desktop database is local to that computer and is not synchronized to Android or other computers.

Build the installer from `desktop` with `npm run dist` (or from the repository root with `npm run desktop:build`). The generated installer is unsigned and Windows may show an unknown-publisher warning.

## Android APK

The existing Android APKs are prototypes, not distribution releases. Android devices cannot reach a desktop's `localhost`; a hosted HTTPS API and an owner-controlled Android release-signing key are required before a working Android release can be built. Do not distribute the existing prototype or debug APKs as final products.
