# Zamorin Café ERP

Zamorin Café ERP is an enterprise restaurant management platform for café operations, covering procurement, inventory, vendor management, billing, POS, payroll, reporting, and multi-café administration.

## Production Architecture

```
Browser → Vercel (frontend) → Render (backend API) → MongoDB Atlas (database)
                              → Redis (rate limiting, job locks, idempotency)
```

- **Frontend**: Zero-build vanilla JavaScript, hosted on Vercel.
- **Backend**: Express 5 + Mongoose API, hosted on Render.
- **Database**: MongoDB Atlas 3-node replica set.
- **Cache / Coordination**: Redis (distributed rate limiting, job coordination, idempotency keys — not HTTP response caching).
- **Document Storage**: MongoDB Atlas GridFS (production), with Cloudinary as optional media storage.

## Deployment

Full production deployment instructions are in [`DEPLOY.md`](DEPLOY.md).

The guide covers:

1. MongoDB Atlas cluster, user, and network access
2. Render backend service + Redis instance + environment variables
3. Vercel frontend project + environment variables + API proxy
4. Post-deployment testing and default login credentials
5. Troubleshooting common issues

## Repository Structure

```
ZAMORIN-ERP/
├── backend/                # Express 5 + Mongoose API (CommonJS)
├── frontend/               # Zero-build vanilla JS frontend
│   └── src/js/pages/       # Page modules organized by domain
├── scripts/                # Deployment, verification, and audit scripts
├── config/                 # Production configuration manifests
├── docs/                   # Operational and architectural documentation
├── Platform/               # Native clients (Android, Apple, Windows)
├── vercel.json             # Vercel frontend configuration + API proxy
├── render.yaml             # Render backend service blueprint
├── docker-compose.yml      # Local development stack (Mongo + Redis + API + Caddy)
├── Dockerfile              # Production backend image
├── Caddyfile               # Production static frontend server
├── DEPLOY.md               # Production deployment guide
└── README.md               # This file
```

## Default Access

After deployment, the system is seeded with a Primary Master account:

| Field | Value |
|-------|-------|
| Email | `master@zamorincafe.com` |
| App PIN | `847291` |

The password is the value set as `INITIAL_MASTER_PASSWORD` during Render configuration.

## Architecture Freezes

The following areas are architecturally locked and must not be modified:

- **Vendor procurement / GRN / Master-approval lifecycle** — `.agents/rules/vendor_order_lifecycle_freeze.md`
- **Login 2.0 visuals** — `frontend/src/js/pages/login2.js`, `frontend/src/styles/login2.css`
- **Design tokens + five-window navigation** — `frontend/src/styles/tokens.css`, `frontend/src/js/navigation.js`
- **Kitchen Display System (KDS)** — permanently excluded by user mandate

## Verification Commands

Run from the repository root:

```bash
# Syntax-check all backend JavaScript
npm --prefix backend run check

# Verify frontend router imports
node frontend/verifyRouterImports.mjs

# Master system verification (36-check audit)
node scripts/master_system_verification.mjs

# Deployment readiness check
node scripts/check_deploy_readiness.mjs

# Canonical test suite (22 files, ~1m45s)
npm --prefix backend test
```

## License

UNLICENSED