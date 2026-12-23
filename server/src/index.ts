import {
  AzureTableIdempotencyStore,
  InMemoryIdempotencyStore,
  type IdempotencyStore,
} from "./data/idempotency.js";
import { createApp, type AuthMode } from "./http/app.js";
import type { EntraAuthConfig } from "./http/entraAuth.js";
import { SERVER_NAME, SERVER_VERSION } from "./mcp/server.js";

function parsePort(rawPort: string | undefined): number {
  const parsed = Number.parseInt(rawPort ?? "8080", 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`Invalid PORT value: "${rawPort}". Expected an integer between 1 and 65535.`);
  }
  return parsed;
}

function parseAuthMode(rawMode: string | undefined): AuthMode {
  const normalized = rawMode?.trim().toLowerCase();
  if (!normalized || normalized === "apikey") {
    return "apikey";
  }
  if (normalized === "entra") {
    return "entra";
  }
  throw new Error(`Invalid AUTH_MODE value: "${rawMode}". Expected "apikey" or "entra".`);
}

const port = parsePort(process.env.PORT);
const host = process.env.HOST?.trim() || "127.0.0.1";
const authMode = parseAuthMode(process.env.AUTH_MODE);
const apiKey = process.env.MCP_API_KEY?.trim() || undefined;
const allowedOrigins = (process.env.MCP_ALLOWED_ORIGINS ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0);

const entra: EntraAuthConfig | undefined =
  authMode === "entra"
    ? {
        tenantId: process.env.ENTRA_TENANT_ID ?? "",
        apiClientId: process.env.ENTRA_API_CLIENT_ID ?? "",
        publicBaseUrl: process.env.PUBLIC_BASE_URL ?? "",
        requiredScope: process.env.ENTRA_REQUIRED_SCOPE,
      }
    : undefined;

const tableConnectionString = process.env.AZURE_TABLE_STORAGE_CONNECTION_STRING?.trim();
const idempotencyStore: IdempotencyStore = tableConnectionString
  ? new AzureTableIdempotencyStore({
      connectionString: tableConnectionString,
      tableName: process.env.AZURE_TABLE_NAME,
    })
  : new InMemoryIdempotencyStore();

const app = createApp({ authMode, apiKey, entra, allowedOrigins, idempotencyStore });

const server = app.listen(port, host, () => {
  const authStatus =
    authMode === "entra"
      ? "enabled (Entra ID OAuth 2.0 JWT)"
      : apiKey
        ? "enabled (Bearer MCP_API_KEY)"
        : "disabled (local dev mode)";
  console.log(
    `[${SERVER_NAME} v${SERVER_VERSION}] Listening on http://${host}:${port} (MCP: /mcp, Health: /healthz, Auth: ${authStatus}, Idempotency: ${idempotencyStore.backend})`
  );
});

function shutdown(signal: string): void {
  console.log(`[${SERVER_NAME}] Received ${signal}, shutting down gracefully...`);
  server.close((err) => {
    if (err) {
      console.error(`[${SERVER_NAME}] Error during shutdown:`, err);
      process.exit(1);
    }
    process.exit(0);
  });
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
