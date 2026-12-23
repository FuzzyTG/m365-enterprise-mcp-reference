# NovaDesk Declarative Agent (M365 Agents Toolkit + OAuth MCP)

Pro-code **Microsoft 365 Copilot Declarative Agent** wired to the same Entra ID OAuth 2.0 `server/` MCP backend used by Copilot Studio — proving surface portability, shared JWT RBAC, and cross-surface Azure Table Storage idempotency with zero backend changes.

## File Layout

| Path | Purpose |
|---|---|
| `m365agents.yml` | Provision and publish lifecycle (`teamsApp/create`, `oauth/register`, `teamsApp/zipAppPackage`, `copilotAgent/publish`). |
| `appPackage/manifest.json` | Teams/M365 app package envelope (`v1.31`) pointing to `declarativeAgent.json`. |
| `appPackage/declarativeAgent.json` | Declarative agent definition (`v1.9`), persona, `instruction.txt`, and `ai-plugin.json` action binding. |
| `appPackage/ai-plugin.json` | `RemoteMCPServer` plugin (`v2.4`) with `OAuthPluginVault` `reference_id` (`${{MCP_DA_AUTH_ID_NOVADESKMC}}`). |
| `env/.env.dev.example` | Sanitized environment template. Copy to `env/.env.dev` and store secrets only in `env/.env.dev.user` (gitignored). |
| `evals/prompts.json` | Sample evaluation dataset for `@microsoft/m365-copilot-eval`. |

## Prerequisites

- Deployed `server/` running with `AUTH_MODE=entra` (e.g., on Azure Container Apps).
- Entra ID 2-App registration configured per [`../docs/entra-setup.md`](../docs/entra-setup.md), including Redirect URI `https://teams.microsoft.com/api/platform/v1.0/oAuthRedirect` on **App 2** (Client App).
- Microsoft 365 Copilot license and **Upload custom apps** enabled in Teams Admin Center (`App setup policies -> Global`).
- Node.js 22+ and the Microsoft 365 Agents Toolkit VS Code extension or CLI (`@microsoft/m365agentstoolkit-cli`).

## Provisioning Steps

1. Replace `<TENANT_ID>`, `<PROJECT_ID>`, and `https://<your-mcp-host>.azurecontainerapps.io/mcp` in `m365agents.yml` and `appPackage/ai-plugin.json`.
2. Copy `env/.env.dev.example` to `env/.env.dev` and fill in `TEAMS_APP_TENANT_ID`, `MCP_DA_OAUTH_CLIENT_ID_NOVADESKMC` (App 2 Client ID), and `MCP_DA_OAUTH_SCOPE_NOVADESKMC` (`api://<MCP_API_APP_ID>/mcp.access offline_access`).
3. Create `env/.env.dev.user` (gitignored) with App 2's client secret:
   ```dotenv
   SECRET_MCP_DA_OAUTH_CLIENT_SECRET_NOVADESKMC=<your-app2-client-secret>
   ```
4. Provision via CLI (avoids VS Code workspace-trust / login false-positives):
   ```bash
   npx -y @microsoft/m365agentstoolkit-cli auth login m365
   npx -y @microsoft/m365agentstoolkit-cli provision --env dev
   ```
5. Open Microsoft 365 Copilot Chat, select **NovaDesk-DA-MCPdev**, complete the one-time OAuth Sign-in card, and invoke the MCP tools.

## Re-Provisioning Gotchas

- **Rotating App 2 Client ID or Secret:** Clear `MCP_DA_AUTH_ID_NOVADESKMC` in `env/.env.dev` so `oauth/register` re-registers the OAuth Plugin Vault entry.
- **Version Bump Required:** Increment `"version"` in `appPackage/manifest.json` (e.g., `1.0.1` -> `1.0.2`) before re-running `provision`, or M365 Title Service rejects the update with `400 BadRequest: New title must have a higher version than the existing title`.
