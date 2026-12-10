# PMV2 — Zero-Knowledge Family Password Manager

[![CI](https://github.com/jattinmanhas/Password-Manager/actions/workflows/ci.yml/badge.svg)](https://github.com/jattinmanhas/Password-Manager/actions/workflows/ci.yml)

A self-hostable password manager for a household. It has three parts: a **Go API**, a **React web
app** and a **Chrome extension**. All encryption happens on the client. The server stores only
ciphertext and never sees a master password, a vault key or an item in plaintext.

| Component | Stack |
| --- | --- |
| `backend/` | Go 1.24, standard-library `net/http` (no framework), PostgreSQL 16, raw `database/sql` |
| `web/` | React 18, TypeScript, Vite, React Router 7, React Hook Form + Zod |
| `extension/` | Chrome Manifest V3, React, TypeScript, `@crxjs/vite-plugin` |
| Crypto | Argon2id, XChaCha20-Poly1305, X25519 + HKDF-SHA256 (`@noble/hashes`, `@stablelib`), run in a Web Worker |

## Features

- **Encrypted vault:** logins, secure notes, payment cards and bank accounts, organised into named
  vaults and encrypted folders. Items have version history, and deleted items go to a trash you
  can restore from.
- **Family sharing:** invite family members, then share individual items end to end. Each item
  key is re-wrapped for the recipient with X25519, so the server never holds a usable key.
- **Two-factor sign-in:** TOTP authenticator apps, plus an emailed code if the authenticator is
  lost.
- **Account recovery by email:** a forgotten master password can be reset with an emailed code.
  The vault is wiped, because no one but the user can decrypt it.
- **Audit log** of security-relevant account events, with a summary view.
- **Vault health dashboard:** a security score, plus weak and reused password detection.
- **Password generator** with a policy editor and a strength meter.
- **CSV import and export**, with every item encrypted locally before upload.
- **Chrome extension:** detects login forms, autofills, offers to save new logins, generates
  passwords, and auto-locks the vault.

## Architecture

```mermaid
flowchart LR
  subgraph Client["Browser (trusted)"]
    Web["Web app<br/>React + Web Worker crypto"]
    Ext["Chrome extension<br/>popup · service worker · content script"]
  end
  subgraph Server["Server (untrusted with secrets)"]
    API["Go API<br/>controller → service → repository"]
    DB[("PostgreSQL<br/>ciphertext only")]
  end
  Web -- "HTTPS + session cookie<br/>encrypted blobs" --> API
  Ext -- "HTTPS + bearer session<br/>encrypted blobs" --> API
  API --> DB
```

**Backend.** The backend uses a strict layered design in which dependencies only point inward:
`controller → service → repository → domain`. Services depend on repository *interfaces*, so they
can be unit-tested without a database. Routing uses the Go 1.22+ `http.ServeMux` method patterns
behind a small `routeGroup` helper for middleware chaining. Cross-cutting concerns are handled in
middleware: session auth, CORS, per-IP rate limiting on auth routes, security headers
(CSP, HSTS, no-store), a request size cap, and structured `slog` request logging. Migrations run
on startup.

**Web.** The web app is organised by feature (`src/features/<domain>/{pages,components,services,hooks}`).
The slow Argon2id key derivation and bulk decryption run in a **Web Worker**, so the UI stays
responsive. Decrypted vault state lives only in memory, in a React context.

**Extension.** The service worker holds the session and the lock state. Lock state is kept in
`chrome.storage.session`, which clears when the browser closes, and an auto-lock alarm locks the
vault after a period of inactivity. The content script detects login forms and asks the popup to
autofill or save. The extension uses the same crypto module as the web app.

## Security model

```
master password ──Argon2id(server-supplied params, random salt)──► KEK  (never leaves the client)
KEK ──wraps──► per-item DEK ──XChaCha20-Poly1305──► item ciphertext (title, fields, vault name)
master password ──Argon2id(salt = H(email))──► login verifier ──SHA-256(pepper ‖ ·)──► stored hash
```

- **Zero-knowledge storage:** every item is encrypted with its own random DEK, which is in turn
  wrapped by a key-encryption key (KEK) derived from the master password. Titles, URLs, usernames
  and vault names are all inside the ciphertext.
- **No plaintext password on the wire:** login sends an Argon2id-derived *verifier*, never the
  master password. The server stores only a peppered hash of the verifier and compares it in
  constant time. The verifier and the KEK use different salts, so the server cannot derive one
  from the other.
- **Sharing:** the sender computes `X25519(sender_priv, recipient_pub)`, passes the result through
  HKDF-SHA256 (bound to both public keys), and uses it to wrap the item's DEK. Each user's X25519
  private key is stored wrapped by their own KEK.
- **Sessions:** session tokens are random and stored hashed. Cookies are `HttpOnly`, `SameSite`,
  and `Secure` in production. Password-reset tokens are a separate session *purpose* and cannot
  call the normal API.
- **Abuse resistance:** auth routes are rate-limited, emailed codes are hashed with a 10-minute
  lifetime and a 5-attempt limit, and TOTP verification is throttled.

### Known limitations

This is a portfolio project. It has not been independently audited and should not be relied on
for real secrets. Areas I know need more work:

- The extension's host permissions are broad (`https://*/*`). Autofill should be strictly bound
  to the item's saved origin, and it should refuse to fill on `http:` pages.
- The web app has no in-app master-password change (rotating the KEK) and no idle auto-lock, and
  copied passwords are not cleared from the clipboard automatically.
- Items saved before encrypted metadata was introduced keep their vault name in plaintext until
  they are next edited.
- A password reset deletes the vault. This is deliberate: with zero-knowledge encryption there is
  no way to recover it.

## Getting started

**Prerequisites:** Docker, Go 1.24+ and Node 22+.

```bash
./scripts/dev.sh                   # creates backend/.env + web/.env, starts PostgreSQL and the API on :8080
curl http://localhost:8080/healthz
```

```bash
cd web && npm install && npm run dev                 # web app on http://localhost:5173
cd extension && npm install && npm run build         # then load extension/dist as an unpacked extension
```

Emails (password-reset and MFA-recovery codes) are printed to the API log when `RESEND_API_KEY`
is empty, so no email provider is needed for local development.

### Running without Docker

Point `DATABASE_URL` in `backend/.env` at any PostgreSQL 16 instance, then:

```bash
cd backend && make run     # migrations run automatically on startup
```

## Testing

```bash
cd backend && go test -race -cover ./...   # service, controller, middleware and crypto-helper tests
cd web && npm run typecheck && npm run crypto:check   # client crypto round-trips, tamper and sharing checks
cd extension && npm run typecheck
```

On every push and pull request, CI runs gofmt, vet, the tests and builds for all three components
([`.github/workflows/ci.yml`](.github/workflows/ci.yml)).

## API overview

Every route lives under `/api/v1`. All routes require a session except registration, login,
recovery, `GET /vault/kdf-params` and `/healthz`.

| Area | Routes |
| --- | --- |
| Auth | `POST /auth/register`, `/auth/login`, `/auth/logout`, `GET /auth/me`, `PUT /auth/profile` |
| Recovery | `POST /auth/password-reset/{request,verify,confirm}`, `POST /auth/mfa/email/request` |
| TOTP | `POST /auth/totp/{setup,enable,verify,disable}` |
| Vault | `GET /vault/kdf-params`, `GET /vault/salt`, CRUD on `/vault/items` (`/bulk`, `/trash`, `/{id}/history`, `/{id}/restore`) |
| Sharing | `PUT/GET /users/keys`, `GET /users/keys/lookup`, `/vault/items/{id}/shares`, `GET /vault/shared`, `GET /vault/shared/sent` |
| Folders | CRUD on `/folders` (folder names are encrypted) |
| Family | `/family/request` (send, accept, reject), `GET /family`, `GET /family/requests`, `DELETE /family/{user_id}` |
| Audit | `GET /audit`, `GET /audit/summary`, `DELETE /audit` |

## Deployment

`render.yaml` deploys the API as a Docker service on Render. The web app is a static Vite build
and can be deployed to any static host, such as Vercel, with `VITE_API_BASE_URL` set to the API's
URL. In production, set `APP_ENV=production` (this enables `Secure` cookies and HSTS), give
`AUTH_TOKEN_PEPPER` a unique value, and set `TRUSTED_PROXY_COUNT` to match your proxy setup.
