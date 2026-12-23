# Microsoft Entra ID 2-App OAuth 2.0 Setup Guide

This guide configures the **2-App Entra ID ("Lock vs. Keychain")** registration model required to protect `server/` with User-Delegated OAuth 2.0 and connect **Microsoft Copilot Studio** and/or **Microsoft 365 Agents Toolkit Declarative Agents**.

> **Why Manual OAuth 2.0 (No RFC 7591 DCR)?**  
> Microsoft Entra ID intentionally does not support Dynamic Client Registration (DCR). Open self-registration would allow unvetted clients to mint tenant app registrations, bypass admin consent, and spoof redirect URIs. Enterprise MCP connectors therefore use explicit Entra App Registrations and manual OAuth 2.0 configuration.

---

## Placeholders Used in This Guide

| Placeholder | Meaning |
|---|---|
| `<TENANT_ID>` | Your Entra ID Directory (tenant) ID |
| `<MCP_API_APP_ID>` | Application (client) ID of **App 1** (`NovaDesk MCP Server` — the Resource Server / "Lock") |
| `<CLIENT_APP_ID>` | Application (client) ID of **App 2** (`NovaDesk MCP Client` — the Confidential OAuth Client / "Keychain") |
| `https://<your-mcp-host>.azurecontainerapps.io` | Public HTTPS base URL of your deployed `server/` container |

---

## Step 1 — Register App 1: `NovaDesk MCP Server` (Resource Server / "The Lock")

App 1 defines the protected API surface, delegated scope, and App Roles that `server/` validates via JWKS.

1. In **Microsoft Entra admin center** -> **App registrations** -> **New registration**:
   - **Name:** `NovaDesk MCP Server`
   - **Supported account types:** *Accounts in this organizational directory only (Single tenant)*
   - **Redirect URI:** Leave blank (App 1 is an API, not an interactive client).
   - Copy **Application (client) ID** as `<MCP_API_APP_ID>` and **Directory (tenant) ID** as `<TENANT_ID>`.
2. **Expose an API:**
   - Set **Application ID URI** to `api://<MCP_API_APP_ID>`.
   - Click **Add a scope**:
     - **Scope name:** `mcp.access`
     - **Who can consent:** Admins and users (or Admins only per org policy)
     - **State:** Enabled
   - Resulting scope URI: `api://<MCP_API_APP_ID>/mcp.access`.
3. **Define App Roles (App Registration = Blueprint):**
   - Go to **App roles** -> **Create app role** and add both roles (Allowed member types: **Users/Groups**):
     - Display name: `NovaDesk On-Call Engineer` | Value: `NovaDesk.OnCall`
     - Display name: `NovaDesk Viewer` | Value: `NovaDesk.Viewer`

---

## Step 2 — Assign Roles in Enterprise Applications ("Class vs. Instance")

Entra separates **App registrations** (the developer blueprint where roles are *defined*) from **Enterprise applications** (the tenant service principal instance where IT admins *assign* users/groups and apply Conditional Access).

1. Go to **Enterprise applications** -> search for `NovaDesk MCP Server`.
2. Open **Users and groups** -> **Add user/group**.
3. Assign test or production users to `NovaDesk.OnCall` (can read elevated incident fields and create escalation tickets) or `NovaDesk.Viewer` (read-only; blocked from `create_escalation_ticket` with `FORBIDDEN_ROLE`).
4. *(Optional, recommended for production)* Under **Properties**, set **Assignment required?** to **Yes** so unassigned users cannot obtain tokens for this API.

---

## Step 3 — Register App 2: `NovaDesk MCP Client` (OAuth Client / "The Keychain")

App 2 is the confidential OAuth 2.0 client used by Copilot Studio's Power Platform Custom Connector and/or the M365/Teams OAuth Plugin Vault to obtain user-delegated tokens for App 1.

1. Go to **App registrations** -> **New registration**:
   - **Name:** `NovaDesk MCP Client`
   - **Supported account types:** *Single tenant*
   - Copy **Application (client) ID** as `<CLIENT_APP_ID>`.
2. **API permissions:**
   - Click **Add a permission** -> **APIs my organization uses** -> select `NovaDesk MCP Server`.
   - Choose **Delegated permissions** -> check `mcp.access` -> **Add permissions**.
   - Click **Grant admin consent** for your tenant.
3. **Certificates & secrets:**
   - Go to **Client secrets** -> **New client secret** -> copy the generated **Value** immediately (never commit it to Git).
4. **Authentication -> Redirect URIs (Web):**
   - For **M365 Agents Toolkit / M365 Copilot Declarative Agent**, add:
     ```text
     https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect
     ```
   - For **Copilot Studio**, add the **exact connector-specific Redirect URI** generated after creating the MCP connector in Step 4B:
     ```text
     https://global.consent.azure-apim.net/redirect/<connector-specific-suffix>
     ```
     *(Entra enforces an exact URI match and returns `AADSTS50011` if only the base `/redirect` path is registered.)*

---

## Step 4 — Wire Manual OAuth 2.0 on Your Client Surface

Both surfaces request the exact same App 1 scope and hit the exact same `server/` backend.

### Option A: Microsoft 365 Agents Toolkit Declarative Agent (`declarative-agent/`)

1. Update `declarative-agent/m365agents.yml` and `declarative-agent/appPackage/ai-plugin.json` with `<TENANT_ID>` and `https://<your-mcp-host>.azurecontainerapps.io/mcp`.
2. Copy `declarative-agent/env/.env.dev.example` to `declarative-agent/env/.env.dev` and set:
   - `TEAMS_APP_TENANT_ID=<TENANT_ID>`
   - `MCP_DA_OAUTH_CLIENT_ID_NOVADESKMC=<CLIENT_APP_ID>`
   - `MCP_DA_OAUTH_SCOPE_NOVADESKMC=api://<MCP_API_APP_ID>/mcp.access offline_access`
3. Put App 2's client secret in gitignored `declarative-agent/env/.env.dev.user`:
   ```dotenv
   SECRET_MCP_DA_OAUTH_CLIENT_SECRET_NOVADESKMC=<your-app2-client-secret>
   ```
4. Provision with the Agents Toolkit CLI:
   ```bash
   cd declarative-agent
   npx -y @microsoft/m365agentstoolkit-cli auth login m365
   npx -y @microsoft/m365agentstoolkit-cli provision --env dev
   ```

### Option B: Microsoft Copilot Studio (Manual OAuth 2.0)

1. In Copilot Studio -> **Tools** -> **Add a tool** -> **Model Context Protocol**.
   - Avoid parentheses or special characters in the MCP server display name (use a plain alphanumeric name such as `NovaDesk OAuth Server`).
   - **Server URL:** `https://<your-mcp-host>.azurecontainerapps.io/mcp`
   - **Authentication:** `OAuth 2.0` -> **Manual**
2. Fill in the OAuth fields:
   - **Client ID:** `<CLIENT_APP_ID>`
   - **Client secret:** App 2 client secret value
   - **Authorization URL:** `https://login.microsoftonline.com/<TENANT_ID>/oauth2/v2.0/authorize`
   - **Token URL:** `https://login.microsoftonline.com/<TENANT_ID>/oauth2/v2.0/token`
   - **Refresh URL:** `https://login.microsoftonline.com/<TENANT_ID>/oauth2/v2.0/token`
   - **Scopes:** `api://<MCP_API_APP_ID>/mcp.access offline_access`
3. Save the connector, copy the generated **Redirect URL** (`https://global.consent.azure-apim.net/redirect/<connector-specific-suffix>`), and register it on **App 2** in Entra ID (Step 3.4) before testing sign-in.

---

## Step 5 — Configure `server/` and Verify Endpoints

Set the following environment variables on your Azure Container App (or local `.env`):

```dotenv
AUTH_MODE=entra
ENTRA_TENANT_ID=<TENANT_ID>
ENTRA_API_CLIENT_ID=<MCP_API_APP_ID>
PUBLIC_BASE_URL=https://<your-mcp-host>.azurecontainerapps.io
ENTRA_REQUIRED_SCOPE=mcp.access
AZURE_TABLE_STORAGE_CONNECTION_STRING=<your-storage-connection-string>
AZURE_TABLE_NAME=NovaDeskIdempotency
```

Run the three smoke checks against your deployed host:

```bash
# 1. Health & idempotency backend check -> 200 OK
curl -fsS https://<your-mcp-host>.azurecontainerapps.io/healthz

# 2. RFC 9728 Protected Resource Metadata -> 200 OK
curl -fsS https://<your-mcp-host>.azurecontainerapps.io/.well-known/oauth-protected-resource

# 3. Unauthenticated /mcp challenge -> 401 + WWW-Authenticate header
curl -i -X POST https://<your-mcp-host>.azurecontainerapps.io/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
```

> **When do you need On-Behalf-Of (OBO)?**  
> Only when your MCP server calls a *downstream* OAuth-protected API (such as Microsoft Graph) as the signed-in user (Hop 2). Because `server/` owns its own data store and Azure Table Storage backend, **User-Delegated OAuth 2.0 (Hop 1)** is sufficient and avoids unnecessary token-exchange latency and consent surface.
