# M365 Enterprise MCP Reference Architecture

A production-oriented reference monorepo showing how to build, secure, and operate a **Streamable HTTP Model Context Protocol (MCP)** server behind **Microsoft Entra ID User-Delegated OAuth 2.0** and connect it to both **Microsoft Copilot Studio** and a pro-code **Microsoft 365 Copilot Declarative Agent**.

> **Disclaimer:** *I work at Microsoft; views and code in this repository are my own and do not represent Microsoft. All scenarios, identities, and sample data are fictional.*

---

## Why This Exists (Beyond Local `stdio` Demos)

Most MCP tutorials stop at a local `stdio` process or a shared static API key, which breaks down in enterprise Microsoft 365 environments:

- **No per-user attribution or RBAC:** A static API key or app-only Service Principal cannot distinguish an on-call engineer from a read-only viewer or produce user-level audit trails.
- **Confused-deputy risk:** If an MCP tool accepts a `caller_role` parameter from the LLM, prompt injection or model hallucination can escalate privileges.
- **Duplicate side effects on retry/cold start:** Serverless container scale-to-zero and multi-replica fan-out wipe in-memory idempotency maps, causing duplicate tickets or writes on retry.
- **Client lock-in:** Teams often couple auth and tool logic to a single agent surface instead of sharing one identity-hardened MCP backend across Copilot Studio and M365 Copilot.

This reference architecture solves all four using a fictional CloudOps incident-escalation domain (**NovaDesk**).

---

## Repository Structure

```text
m365-enterprise-mcp-reference/
├── server/                 # TypeScript Streamable HTTP MCP server (Entra JWKS, RFC 9728, Table Storage idempotency)
├── declarative-agent/      # Pro-code M365 Agents Toolkit Declarative Agent wired to server/ via OAuthPluginVault
├── docs/
│   └── entra-setup.md      # Step-by-step Entra ID 2-App ("Lock vs. Keychain") & client OAuth wiring guide
├── LICENSE                 # MIT
└── README.md
```

---

## 2-App Entra ID OAuth 2.0 Sequence ("Lock vs. Keychain")

Entra ID uses two separate registrations so resource protection is decoupled from client token brokering:
- **App 1 (`NovaDesk MCP Server` — "The Lock"):** Resource Server exposing delegated scope `api://<MCP_API_APP_ID>/mcp.access` and App Roles (`NovaDesk.OnCall`, `NovaDesk.Viewer`).
- **App 2 (`NovaDesk MCP Client` — "The Keychain"):** Confidential OAuth client representing Copilot Studio's Custom Connector or the M365/Teams OAuth Plugin Vault, requesting `mcp.access offline_access` on behalf of the signed-in user.

```mermaid
sequenceDiagram
    autonumber
    actor U as User (M365 Copilot / Copilot Studio)
    participant O as Copilot Orchestrator
    participant V as OAuth Token Broker (App 2: The Keychain)
    participant E as Microsoft Entra ID
    participant S as server/ on ACA (App 1: The Lock)
    participant T as Azure Table Storage

    U->>O: Prompt invoking NovaDesk MCP tool
    opt First-time user sign-in
        O->>V: Request delegated token
        V-->>U: OAuth Sign-in Card
        U->>E: Interactive login + consent (App 2)
        E-->>V: Redirect with 1-time auth code
        V->>E: Exchange code + App 2 secret at /token
        E-->>V: JWT Access Token (aud=App 1, oid, roles) + Refresh Token
    end
    O->>V: Fetch cached / silently refreshed Bearer JWT
    V-->>O: Bearer JWT
    O->>S: POST /mcp + Bearer JWT
    S->>S: Verify RS256 signature via Entra JWKS<br/>Derive verified_role & caller_oid (ignore LLM caller_role)
    S->>T: Atomic createEntity (idempotency_key + request_hash)
    T-->>S: Created / 409 Replay / IDEMPOTENCY_CONFLICT
    S-->>O: JSON-RPC tool result
    O-->>U: Grounded response
```

---

## Production Patterns Implemented in `server/`

| Pattern | Implementation | Why It Matters |
|---|---|---|
| **Manual OAuth 2.0 (No DCR)** | Explicit 2-App Entra registration (`docs/entra-setup.md`) | Entra ID intentionally does not support RFC 7591 Dynamic Client Registration to prevent unvetted client proliferation, consent phishing, and governance bypass. |
| **RFC 9728 Resource Metadata** | `GET /.well-known/oauth-protected-resource` + `401` `WWW-Authenticate` (`src/http/entraAuth.ts`, `src/http/app.ts`) | Standards-compliant OAuth discovery advertising `authorization_servers` and `scopes_supported` to MCP clients. |
| **Cryptographic JWKS Validation** | `jose` `createRemoteJWKSet` + `jwtVerify` (`src/http/entraAuth.ts`) | Enforces `RS256`, Entra v1 & v2 issuers, exact API audience (`<MCP_API_APP_ID>` / `api://<MCP_API_APP_ID>`), expiration, and `mcp.access` scope. |
| **Confused-Deputy Defense** | `deriveCallerContextFromPayload` + tool handlers (`src/tools/handlers.ts`) | Under `AUTH_MODE=entra`, untrusted LLM-supplied `caller_role` arguments are **ignored**; `verified_role` and `caller_oid` come exclusively from verified JWT `roles`/`oid` claims (defined in App Registration, assigned in Enterprise Application). `viewer` calls to `create_escalation_ticket` fail with `FORBIDDEN_ROLE`. |
| **Durable Idempotency + Hash Conflict** | `AzureTableIdempotencyStore` (`src/data/idempotency.ts`) | Atomic `createEntity` + HTTP `409 Conflict` replay survives scale-to-zero and multi-replica concurrency. Reusing an `idempotency_key` with a different payload returns `IDEMPOTENCY_CONFLICT` (`request_hash` check). |

> **Auth scope note:** `server/` implements **User-Delegated OAuth 2.0 (Hop 1)** for self-owned storage (`AUTH_MODE=apikey` is for local dev only); add **OAuth 2.0 On-Behalf-Of (Hop 2)** only when an MCP server must call downstream OAuth-protected APIs (e.g., Microsoft Graph) as the signed-in user.

---

## Client Integration: Copilot Studio vs. M365 Agents Toolkit

Swapping agent surfaces swaps **only the orchestrator and OAuth token broker**. The MCP server (`server/`), Entra Resource App (App 1), JWKS RBAC, and Azure Table Storage idempotency remain **100% identical and shared across surfaces** (an idempotency key written from Copilot Studio is enforced identically when replayed from M365 Copilot Chat).

| Dimension | Copilot Studio (Low-Code) | M365 Agents Toolkit Declarative Agent (`declarative-agent/`) |
|---|---|---|
| **Agent definition** | Copilot Studio web canvas (persisted in Dataverse) | Git-tracked JSON manifests (`manifest.json`, `declarativeAgent.json`, `ai-plugin.json`) |
| **Control plane / ALM** | Power Platform Solutions & Environments | M365/Teams App Package (`appPackage.*.zip`) + M365 Title Service |
| **OAuth broker & Redirect URI** | Power Platform Custom Connector (`https://global.consent.azure-apim.net/redirect/<suffix>`) | Teams/M365 OAuth Plugin Vault (`https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect`) |
| **CI/CD & governance** | Low-code maker velocity; Managed Environments | PR-diffable instructions/tool bindings, env promotion, automated eval gates |
| **Backend MCP (`server/`)** | Shared unchanged | Shared unchanged |

---

## When NOT to Build a Custom MCP Server

> If your team is small (<10 GB), has no dedicated engineering team, and only needs standard CRUD with built-in UI, RBAC, and Solutions/ALM, start with **Microsoft Dataverse + Dataverse MCP Server** instead. Drop to a custom MCP server on Azure when you need strict write idempotency, payload-hash conflict checks, or Azure-scale data and seat economics.

---

## Quickstart

### 1. Run and Test the MCP Server Locally

```bash
cd server
cp .env.example .env
npm ci
npm test
npm run build
npm start
```

The server listens on `http://127.0.0.1:8080` in `AUTH_MODE=apikey` (open for local dev when `MCP_API_KEY` is unset) with an in-memory idempotency store. Verify health:

```bash
curl -fsS http://127.0.0.1:8080/healthz
```

### 2. Enable Entra ID OAuth 2.0 + Azure Table Storage

Follow [`docs/entra-setup.md`](./docs/entra-setup.md) to register **App 1** (`NovaDesk MCP Server`) and **App 2** (`NovaDesk MCP Client`), assign App Roles in Enterprise Applications, and configure `AUTH_MODE=entra` + `AZURE_TABLE_STORAGE_CONNECTION_STRING`.

### 3. Provision the M365 Declarative Agent

Follow [`declarative-agent/README.md`](./declarative-agent/README.md) to populate `declarative-agent/env/.env.dev` + `.env.dev.user` and provision via the Microsoft 365 Agents Toolkit CLI.

---

## License

MIT — see [`LICENSE`](./LICENSE).
