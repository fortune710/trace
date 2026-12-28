## Trace

Trace is AI agent that scans your vibe-coded apps for security vulnerabilities and pre-launch mistakes that could cost you or your users when you hit production. The agentic era has given anyone the ability to build an entire application end-to-end without needing technical or product expertise.

But to launch an app on any platform, there are technical, product and legal decisions to be made to prevent you or your users from being compromised. Trace exposes those gaps present in your app that need your attention before launching to the market.

Trace is built for the non-technical builders who lack the technical and product expertise for successfully launching in application on a production environment and into the market.


## System Architecture

On a high level, Trace will operate with the client-server model, with the server layer being a combination of a relational database, API server and a cache (for saving frequently accessed data). 


## Tech Stack 

- React: The library of choice for building the user interface for Trace, with the Typescript programming language. React was chosen because it the most popular library for building user-interfaces with huge community support.

- Fast API: The library of choice for building the API server, with the Python programming language. FastAPI makes it easy and flexible to build APIs in Python.

- PostgreSQL: The relational database of choice for storing data.

- Redis: The cache client for saving frequently-accessed data to improve API server performance.

- Langchain/Langgraph: For building and orchestrating AI agents and coordinating AI workflows.

- Langsmith: For adding observabilty to AI agent and workflow runs to ensure reliability of results and findings.

- Sentry: For error monitoring and observability of API serve and user interface to ensure reliability of the platform.

## Symlinks on Windows

`CLAUDE.md` and the folders under `.claude/skills/` are symlinks. Without symlink
support, Git writes them as one-line text files, and Claude Code misses the
project's instructions and skills. Turn on Windows Developer Mode, then clone
with:

```bash
git clone -c core.symlinks=true https://github.com/fortune710/trace.git
```

## Local services

Docker Compose runs the FastAPI backend, email worker, review-dispatch worker,
PostgreSQL, Redis, RabbitMQ, Mailpit, and a local Vault Transit service.

Install Docker with Compose, [Bun](https://bun.sh/), and Python 3 (for generating
secrets). Start Docker, then from the repository root:

1. Copy `.env.example` to `.env` and `frontend/.env.example` to
   `frontend/.env.local`. Configure them using the tables below; keep both files
   private and never commit real secrets.

   ```bash
   cp .env.example .env
   cp frontend/.env.example frontend/.env.local
   ```
2. Generate a separate value for each of `AUTH_JWT_PRIVATE_KEY`,
   `AUTH_TOKEN_HASH_KEY`, `AUTH_CSRF_HMAC_KEY`, and `AUTH_AUDIT_HASH_KEY`:

   ```bash
   python3 -c 'import secrets; print(secrets.token_urlsafe(32))'
   ```

   Run the command four times and put one result in each field. Also generate a
   distinct development-only `VAULT_DEV_ROOT_TOKEN_ID`.
3. Start the backend and dependencies. Compose runs the migration service before
   starting the backend; the API itself does not apply migrations:

   ```bash
   docker compose up --build --wait
   ```

4. In a second terminal start the frontend:

   ```bash
   cd frontend
   bun install --frozen-lockfile
   bun run dev
   ```

Open [Trace](http://localhost:5173), the [API health endpoint](http://localhost:8000/health),
or [Mailpit](http://localhost:8025) to view local verification emails. Stop Vite
with Ctrl-C.

### Backend environment (`.env`)

The example contains local defaults; replace passwords and empty required keys.
URLs with Docker hostnames below are for containers, not the browser. Use
URL-safe passwords or percent-encode special characters in URL credentials.
`TRACE_INTERNAL_PASSWORD` must itself be URL-safe (for example, letters,
digits, `-`, and `_`): Compose inserts it directly into worker database URLs,
so encoding `INTERNAL_DATABASE_URL` alone does not fix those URLs.

| Variables | Local value, format, and source |
| --- | --- |
| `POSTGRES_PASSWORD`, `TRACE_APP_PASSWORD`, `TRACE_INTERNAL_PASSWORD`, `TRACE_CREDENTIAL_MAINTENANCE_PASSWORD` | Choose distinct local passwords. The four URLs below must use the corresponding password. Existing database volumes retain their initial passwords. |
| `MIGRATION_DATABASE_URL`, `DATABASE_URL`, `INTERNAL_DATABASE_URL`, `MAINTENANCE_DATABASE_URL` | PostgreSQL URLs for `trace`, `trace_app`, `trace_internal`, and `trace_credential_maintenance` respectively, at `postgres:5432/trace`. Match each password to the corresponding variable above. |
| `RABBITMQ_USER`, `RABBITMQ_PASSWORD` | Choose local credentials. The example interpolates them into both `AUTH_RABBITMQ_URL` and `REVIEW_RABBITMQ_URL`; if overriding either URL, its credentials must match. |
| `REDIS_URL`, `SMTP_HOST`, `SMTP_PORT` | Keep `redis://redis:6379/0`, `mailpit`, and `1025` for the bundled services. |
| `AUTH_JWT_PRIVATE_KEY`, `AUTH_TOKEN_HASH_KEY`, `AUTH_CSRF_HMAC_KEY`, `AUTH_AUDIT_HASH_KEY` | Required distinct base64url-encoded 32-byte values generated above. The JWT key is an Ed25519 private seed. |
| `VAULT_DEV_ROOT_TOKEN_ID` | A unique local-only secret generated above; Compose bootstraps the backend's restricted Vault token from it. |
| `AUTH_ENVIRONMENT`, `AUTH_COOKIE_SECURE`, `AUTH_COOKIE_SAME_SITE` | Use `development`, `false`, `lax` locally. Environments: `development`, `test`, `production`; SameSite: `lax`, `strict`, `none`. `none` requires secure cookies. |
| `AUTH_ALLOWED_ORIGINS`, `AUTH_FRONTEND_URL` | JSON origin list and URL; defaults in the example both use `http://localhost:5173`. They must match the actual browser frontend origin, including scheme and port. |
| `AUTH_DESKTOP_ALLOWED_ORIGINS` | JSON list of permitted desktop origins; retain the example for Tauri development. Wildcards are not allowed. |
| `AUTH_JWT_ISSUER`, `AUTH_JWT_AUDIENCE`, `AUTH_JWT_KID` | Non-empty issuer, audience, and active key identifier; use the example's local values. `AUTH_JWT_VERIFICATION_KEYS` is a JSON map, normally `{}` until key rotation. |
| `AUTH_CREDENTIAL_ENCRYPTION_PROVIDER` | `vault` for the supplied Compose stack, or `local` for local encryption. With `local`, set a separate 32-byte base64url `AUTH_CREDENTIAL_ENCRYPTION_KEY`; rotation settings are in the example. |
| `AUTH_VAULT_ADDR`, `AUTH_VAULT_TRANSIT_MOUNT`, `AUTH_VAULT_TRANSIT_KEY`, `AUTH_VAULT_EMAIL_TRANSIT_KEY` | Keep the example's Vault address and key names for the bundled Vault bootstrap. Timeout and renewal settings are in `.env.example`. |
| `AUTH_EMAIL_FROM`, `AUTH_EMAIL_MAX_RETRIES`, `AUTH_EMAIL_RETRY_DELAYS_SECONDS` | Local sender and retry policy. The retry count must currently be `3`, and the JSON list must contain exactly three positive delays (at most 86400 seconds each). |
| `AUTH_GITHUB_CLIENT_ID`, `AUTH_GITHUB_CLIENT_SECRET`, `AUTH_GITHUB_REDIRECT_URI` | Optional for GitHub OAuth. Create a GitHub OAuth app and use its client ID and secret; register the exact callback URL shown in the example. |
| `AUTH_GOOGLE_CLIENT_ID`, `AUTH_GOOGLE_CLIENT_SECRET`, `AUTH_GOOGLE_REDIRECT_URI` | Optional for Google OAuth. Create a Google Cloud OAuth client and register the exact callback URL shown in the example. |
| `TAVILY_API_KEY` | Optional; obtain a key from Tavily to enable public-web research. |
| `AGENT_OPENAI_API_KEY`, `AGENT_ANTHROPIC_API_KEY`, `AGENT_GOOGLE_API_KEY`, `AGENT_XAI_API_KEY` | Optional provider keys for agent execution; obtain the key for the provider you use from that provider's developer console. |
| `LANGSMITH_TRACING`, `LANGSMITH_API_KEY`, `LANGSMITH_ENDPOINT`, `LANGSMITH_PROJECT` | Optional tracing. `LANGSMITH_TRACING` defaults to `false`; when `true`, obtain an API key from LangSmith. Inputs and outputs are hidden by default. |
| `REVIEW_MAX_ATTEMPTS`, `REVIEW_RETRY_BASE_SECONDS`, `REVIEW_RETRY_MAX_SECONDS`, `REVIEW_POLL_SECONDS`, `REVIEW_PROCESSING_TIMEOUT_SECONDS` | Optional review-worker tuning; use the example defaults. Maximum retry delay must be at least the base delay. |
| `BACKEND_HTTP_PORT` | Optional host port, default `8000`. If changed, update the frontend API URL, OAuth callback URLs and their provider registrations. |

For skills.sh, configure the optional local `VERCEL_OIDC_TOKEN` using
`vercel env pull`; production proxy configuration is described in the example.
Other service and test defaults are defined in `compose.yaml` and `.env.example`.

### Frontend environment (`frontend/.env.local`)

Vite embeds `VITE_` values in browser code: never put backend secrets here.
Restart the frontend after editing these values. Mode-specific files such as
`frontend/.env.web` supply defaults; `.env.local` overrides them.

| Variable | Value and source |
| --- | --- |
| `VITE_API_BASE_URL` | Browser-accessible API URL, default `http://localhost:8000`; its port must match `BACKEND_HTTP_PORT`. |
| `VITE_APP_MODE` | `web` or `desktop`; the checked-in mode files select the appropriate value. |
| `VITE_POSTHOG_KEY`, `VITE_POSTHOG_HOST` | Optional PostHog project key and ingestion host; obtain the project key from PostHog. The example host is `https://us.i.posthog.com`. |
| `VITE_APP_VERSION` | Optional displayed analytics version; defaults to `0.0.0`. |
| `VITE_DESKTOP_DOWNLOAD_URL` | Optional URL overriding the desktop download link. |

PostgreSQL, Redis, RabbitMQ, Mailpit SMTP, and Vault stay on private Docker networks. The backend and worker connect to them as `postgres`, `redis`, `rabbitmq`, `mailpit`, and `vault`.

Stop the stack cleanly with:

```bash
docker compose down
```

This preserves PostgreSQL and RabbitMQ data. Use `docker compose down -v` only when you want to delete local data.

The backend container runs [start.sh](backend/start.sh) with locked dependencies and without runtime downloads. It is non-root, has a read-only filesystem, cannot gain new privileges, and exposes only the API port on localhost. The backend and data service images are pinned to immutable digests; update them deliberately as part of maintenance.

For VPS HTTPS, NGINX routing, certificate issuance, and renewal, see
[Production HTTPS and API routing](docs/production-https.md).

## Authentication security configuration

Phase 3 uses a 60-minute Ed25519-signed JWT access token and a rotating opaque refresh token that expires after seven days. Both are designed to be sent only in HttpOnly cookies; they are never returned in JSON responses or stored in browser storage. Email/password accounts require email verification before they can sign in.

Before starting the backend, generate distinct local values for `AUTH_JWT_PRIVATE_KEY`, `AUTH_TOKEN_HASH_KEY`, `AUTH_CSRF_HMAC_KEY`, `AUTH_AUDIT_HASH_KEY`, and `VAULT_DEV_ROOT_TOKEN_ID` in your untracked `.env` file. The four `AUTH_*_KEY` values must be base64url-encoded 32-byte secrets; the command in `.env.example` produces a suitable value. Startup scripts never generate, replace, or print secrets.

JWT key rotation uses `AUTH_JWT_KID` for the active signing key and `AUTH_JWT_VERIFICATION_KEYS` for the short-lived map of retired key IDs to public keys. Sign only with the active key, retain a retired public key only until every token it signed has expired, then remove it.

Production serves the API at `https://traceapi.fortunealebiosu.dev` with `Secure; SameSite=None` host-only cookies and accepts credentialed CORS requests only from `https://trace.fortunealebiosu.dev` and `https://traceai.vercel.app`. These exact frontend origins are enforced at startup. The browser obtains the signed CSRF value from the API's `/auth/csrf` endpoint and sends it in `X-CSRF-Token` for unsafe authenticated requests.

The complete authentication contract—including session rotation, OAuth PKCE, recovery, rate limits, failure responses, and audit retention—is in [docs/authentication.md](docs/authentication.md).

Register GitHub and Google OAuth applications with these exact local callback URLs:

- `http://localhost:8000/auth/oauth/github/callback`
- `http://localhost:8000/auth/oauth/google/callback`

Use authorization-code OAuth with PKCE. Provider access and refresh tokens are stored only when Trace needs to call the provider later; Vault Transit encrypts them with AES-256-GCM and binds them to the credential owner and provider before persistence. The Compose Vault instance is development-only; [docs/vault-transit.md](docs/vault-transit.md) defines the self-hosted-server requirements and HCP migration path.

## Database migrations

After copying `.env.example` to `.env`, apply migrations with:

```bash
./scripts/migrate.sh
```

This waits for PostgreSQL and runs Alembic in a separate migration-only container. FastAPI startup never changes the database schema automatically.

## Test database

The `test` Compose profile uses a separate PostgreSQL service, `postgres-test`, and the `trace_test` database. It has its own volume and credentials, so integration migrations cannot modify the development database.

Set the four `TEST_*_PASSWORD` values in `.env` and update the corresponding
`TEST_*_DATABASE_URL` passwords to match, then run:

```bash
./scripts/migrate-test.sh
```

Use `TEST_DATABASE_URL` for integration tests. It targets `postgres-test:5432/trace_test` inside the Compose network; do not substitute `DATABASE_URL` or `MIGRATION_DATABASE_URL` in test commands.
