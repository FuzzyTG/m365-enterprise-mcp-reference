import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/http/app.js";

const TENANT_ID = "11111111-2222-3333-4444-555555555555";
const API_CLIENT_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const PUBLIC_BASE_URL = "https://novadesk-mcp.example.azurecontainerapps.io";
const REQUIRED_SCOPE = "mcp.access";

let privateKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;
const activeServers: Server[] = [];

beforeAll(async () => {
  const generated = await generateKeyPair("RS256");
  privateKey = generated.privateKey;
  const publicJwk = await exportJWK(generated.publicKey);
  publicJwk.kid = "test-entra-key-1";
  publicJwk.alg = "RS256";
  publicJwk.use = "sig";
  jwks = createLocalJWKSet({ keys: [publicJwk] });
});

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await new Promise<void>((resolve, reject) => {
        srv.close((err) => (err ? reject(err) : resolve()));
      });
    }
  }
});

async function startEntraServer(logger: (line: string) => void = () => {}): Promise<string> {
  const app = createApp({
    authMode: "entra",
    entra: {
      tenantId: TENANT_ID,
      apiClientId: API_CLIENT_ID,
      publicBaseUrl: `${PUBLIC_BASE_URL}/`,
      requiredScope: REQUIRED_SCOPE,
      jwks,
    },
    logger,
  });

  const server = await new Promise<Server>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  activeServers.push(server);
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

async function mintJwt(overrides: {
  iss?: string;
  aud?: string;
  exp?: string | number;
  scp?: string;
  roles?: string[];
  oid?: string;
  preferred_username?: string;
} = {}): Promise<string> {
  const payload: Record<string, unknown> = {
    oid: overrides.oid ?? "oid-user-001",
    preferred_username: overrides.preferred_username ?? "sre@novadesk.example",
  };
  if (overrides.scp !== undefined) {
    payload.scp = overrides.scp;
  }
  if (overrides.roles !== undefined) {
    payload.roles = overrides.roles;
  }

  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "test-entra-key-1" })
    .setIssuedAt()
    .setIssuer(overrides.iss ?? `https://login.microsoftonline.com/${TENANT_ID}/v2.0`)
    .setAudience(overrides.aud ?? `api://${API_CLIENT_ID}`)
    .setExpirationTime(overrides.exp ?? "5m")
    .sign(privateKey);
}

function parseToolTextPayload(result: Record<string, unknown>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  const first = content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("Expected first content item to be a text JSON payload");
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("Entra ID OAuth 2.0 auth (AUTH_MODE=entra)", () => {
  it("exposes RFC 9728 /.well-known/oauth-protected-resource and returns 401 WWW-Authenticate on missing/invalid tokens", async () => {
    const baseUrl = await startEntraServer();

    // 1. RFC 9728 Protected Resource Metadata
    const metaRes = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(metaRes.status).toBe(200);
    const meta = (await metaRes.json()) as Record<string, unknown>;
    expect(meta).toEqual({
      resource: `${PUBLIC_BASE_URL}/mcp`,
      authorization_servers: [`https://login.microsoftonline.com/${TENANT_ID}/v2.0`],
      scopes_supported: [`api://${API_CLIENT_ID}/${REQUIRED_SCOPE}`],
      bearer_methods_supported: ["header"],
    });

    // 2. /healthz reports entra auth_mode
    const healthRes = await fetch(`${baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      status: "ok",
      auth_enabled: true,
      auth_mode: "entra",
      idempotency_backend: "in-memory",
    });

    const expectedWwwAuth = `Bearer resource_metadata="${PUBLIC_BASE_URL}/.well-known/oauth-protected-resource", scope="api://${API_CLIENT_ID}/${REQUIRED_SCOPE}"`;

    // 3. Missing token -> 401 + WWW-Authenticate
    const missingRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(missingRes.status).toBe(401);
    expect(missingRes.headers.get("www-authenticate")).toBe(expectedWwwAuth);

    // 4. Expired JWT -> 401
    const expiredJwt = await mintJwt({
      scp: REQUIRED_SCOPE,
      exp: Math.floor(Date.now() / 1000) - 60,
    });
    const expiredRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${expiredJwt}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(expiredRes.status).toBe(401);
    expect(expiredRes.headers.get("www-authenticate")).toBe(expectedWwwAuth);

    // 5. Wrong audience -> 401
    const wrongAudJwt = await mintJwt({
      scp: REQUIRED_SCOPE,
      aud: "api://ffffffff-ffff-ffff-ffff-ffffffffffff",
    });
    const wrongAudRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${wrongAudJwt}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(wrongAudRes.status).toBe(401);

    // 6. Wrong/missing required scope -> 401 (even if an authorized role is present)
    const noScopeJwt = await mintJwt({
      scp: "other.scope",
      roles: ["NovaDesk.OnCall"],
    });
    const noScopeRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${noScopeJwt}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list", params: {} }),
    });
    expect(noScopeRes.status).toBe(401);
  });

  it("enforces confused-deputy defense for NovaDesk.Viewer JWT and grants oncall access for NovaDesk.OnCall JWT", async () => {
    const logLines: string[] = [];
    const baseUrl = await startEntraServer((line) => logLines.push(line));

    // --- Viewer JWT attempting privilege escalation via tool args ---
    const viewerJwt = await mintJwt({
      scp: REQUIRED_SCOPE,
      roles: ["NovaDesk.Viewer"],
      oid: "oid-viewer-101",
      preferred_username: "viewer@novadesk.example",
    });

    const viewerClient = new Client({ name: "viewer-client", version: "1.0.0" });
    await viewerClient.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${viewerJwt}` } },
      })
    );

    try {
      // Confused deputy: viewer passes caller_role: "oncall_engineer" -> MUST still get viewer-redacted output
      const incRes = await viewerClient.callTool({
        name: "get_incident",
        arguments: { incident_id: "INC-1042", caller_role: "oncall_engineer" },
      });
      expect(incRes.isError).toBeFalsy();
      const incPayload = parseToolTextPayload(incRes);
      expect(incPayload.auth_source).toBe("entra_jwt");
      expect(incPayload.verified_role).toBe("viewer");
      expect(incPayload.caller_oid).toBe("oid-viewer-101");

      const incident = incPayload.incident as Record<string, unknown>;
      expect(incident.access_scope).toBe("viewer");
      expect("internal_postmortem_notes" in incident).toBe(false);
      expect("customer_contact_email" in incident).toBe(false);

      // Viewer MUST be blocked from on-call writes (create_escalation_ticket)
      const escBlocked = await viewerClient.callTool({
        name: "create_escalation_ticket",
        arguments: {
          incident_id: "INC-1042",
          severity: "sev1",
          reason: "Viewer attempting unauthorized escalation",
          idempotency_key: "entra-viewer-blocked-01",
        },
      });
      expect(escBlocked.isError).toBe(true);
      const blockedPayload = parseToolTextPayload(escBlocked);
      expect((blockedPayload.error as Record<string, unknown>).code).toBe("FORBIDDEN_ROLE");
      expect(blockedPayload.auth_source).toBe("entra_jwt");
      expect(blockedPayload.verified_role).toBe("viewer");
    } finally {
      await viewerClient.close();
    }

    // --- OnCall JWT (also exercises v1 sts.windows.net issuer + raw clientId audience) ---
    const oncallJwt = await mintJwt({
      iss: `https://sts.windows.net/${TENANT_ID}/`,
      aud: API_CLIENT_ID,
      scp: REQUIRED_SCOPE,
      roles: ["NovaDesk.OnCall"],
      oid: "oid-oncall-202",
      preferred_username: "oncall@novadesk.example",
    });

    const oncallClient = new Client({ name: "oncall-client", version: "1.0.0" });
    await oncallClient.connect(
      new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${oncallJwt}` } },
      })
    );

    try {
      // Even if caller_role: "viewer" is passed, JWT-derived verified_role ("oncall_engineer") governs
      const incRes = await oncallClient.callTool({
        name: "get_incident",
        arguments: { incident_id: "INC-1042", caller_role: "viewer" },
      });
      expect(incRes.isError).toBeFalsy();
      const incPayload = parseToolTextPayload(incRes);
      expect(incPayload.auth_source).toBe("entra_jwt");
      expect(incPayload.verified_role).toBe("oncall_engineer");
      expect(incPayload.caller_oid).toBe("oid-oncall-202");

      const incident = incPayload.incident as Record<string, unknown>;
      expect(incident.access_scope).toBe("oncall_engineer");
      expect(incident.internal_postmortem_notes).toEqual(expect.any(String));
      expect(incident.customer_contact_email).toBe("ops-escalation@acmerobotics.example");

      // OnCall can create escalation tickets and records created_by_oid
      const escRes = await oncallClient.callTool({
        name: "create_escalation_ticket",
        arguments: {
          incident_id: "INC-1042",
          severity: "sev1",
          reason: "On-call engineer escalating webhook latency spike",
          idempotency_key: "entra-oncall-esc-01",
        },
      });
      expect(escRes.isError).toBeFalsy();
      const escPayload = parseToolTextPayload(escRes);
      expect(escPayload.auth_source).toBe("entra_jwt");
      expect(escPayload.verified_role).toBe("oncall_engineer");
      expect(escPayload.idempotent_replay).toBe(false);
      expect((escPayload.ticket as Record<string, unknown>).created_by_oid).toBe("oid-oncall-202");
    } finally {
      await oncallClient.close();
    }

    // Verify structured HTTP logs record safe Entra auth metadata and NEVER leak raw JWTs
    expect(logLines.length).toBeGreaterThan(0);
    for (const line of logLines) {
      expect(line).not.toContain(viewerJwt);
      expect(line).not.toContain(oncallJwt);
      expect(line).not.toContain("eyJhbGci");
    }

    const entries = logLines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const viewerToolLog = entries.find(
      (e) => e.rpc_method === "tools/call" && e.verified_role === "viewer"
    );
    expect(viewerToolLog).toMatchObject({
      auth_mode: "entra",
      auth_ok: true,
      verified_role: "viewer",
      has_oid: true,
    });

    const oncallToolLog = entries.find(
      (e) => e.rpc_method === "tools/call" && e.verified_role === "oncall_engineer"
    );
    expect(oncallToolLog).toMatchObject({
      auth_mode: "entra",
      auth_ok: true,
      verified_role: "oncall_engineer",
      has_oid: true,
    });
  });
});
