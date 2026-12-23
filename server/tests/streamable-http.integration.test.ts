import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/http/app.js";

interface RunningServer {
  server: Server;
  baseUrl: string;
}

const activeServers: Server[] = [];

async function startTestServer(
  apiKey?: string,
  logger: (line: string) => void = () => {}
): Promise<RunningServer> {
  const app = createApp({ apiKey, logger });
  const server = await new Promise<Server>((resolve) => {
    const srv = app.listen(0, "127.0.0.1", () => resolve(srv));
  });
  activeServers.push(server);
  const address = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
}

async function stopServer(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await stopServer(srv);
    }
  }
});

function parseToolTextPayload(result: Record<string, unknown>): Record<string, unknown> {
  const content = result.content as Array<{ type: string; text?: string }> | undefined;
  const first = content?.[0];
  if (!first || first.type !== "text" || typeof first.text !== "string") {
    throw new Error("Expected first content item to be a text JSON payload");
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe("NovaDesk Streamable HTTP MCP Server (integration)", () => {
  it("serves GET /healthz and completes initialize, tools/list, and all 4 tools/call paths in stateless mode", async () => {
    const { baseUrl } = await startTestServer();

    // 1. Public health check
    const healthRes = await fetch(`${baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    const healthBody = (await healthRes.json()) as Record<string, unknown>;
    expect(healthBody).toMatchObject({
      status: "ok",
      service: "novadesk-cloudops-mcp",
      transport: "streamable-http",
      mode: "stateless",
      auth_enabled: false,
    });

    // 2. Raw initialize check confirms stateless mode (no mcp-session-id header)
    const rawInitRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "raw-http-test", version: "1.0.0" },
        },
      }),
    });
    expect(rawInitRes.status).toBe(200);
    expect(rawInitRes.headers.get("mcp-session-id")).toBeNull();
    const rawInitText = await rawInitRes.text();
    expect(rawInitText).toContain("novadesk-cloudops-mcp");

    // 3. Connect official MCP SDK Client over Streamable HTTP
    const client = new Client({ name: "integration-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    await client.connect(transport);

    try {
      // tools/list
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        "create_escalation_ticket",
        "get_incident",
        "list_customer_entitlements",
        "search_runbooks",
      ]);

      // Tool 1a: get_incident as default viewer (ACL strips sensitive fields)
      const viewerRes = await client.callTool({
        name: "get_incident",
        arguments: { incident_id: "INC-1042" },
      });
      expect(viewerRes.isError).toBeFalsy();
      const viewerPayload = parseToolTextPayload(viewerRes);
      const viewerIncident = viewerPayload.incident as Record<string, unknown>;
      expect(viewerIncident.incident_id).toBe("INC-1042");
      expect(viewerIncident.access_scope).toBe("viewer");
      expect("internal_postmortem_notes" in viewerIncident).toBe(false);
      expect("customer_contact_email" in viewerIncident).toBe(false);

      // Tool 1b: get_incident as oncall_engineer (includes sensitive fields)
      const oncallRes = await client.callTool({
        name: "get_incident",
        arguments: { incident_id: "INC-1042", caller_role: "oncall_engineer" },
      });
      expect(oncallRes.isError).toBeFalsy();
      const oncallIncident = parseToolTextPayload(oncallRes).incident as Record<string, unknown>;
      expect(oncallIncident.access_scope).toBe("oncall_engineer");
      expect(oncallIncident.internal_postmortem_notes).toEqual(expect.any(String));
      expect(oncallIncident.customer_contact_email).toBe("ops-escalation@acmerobotics.example");

      // Tool 2: list_customer_entitlements (all and filtered)
      const allCustomersRes = await client.callTool({
        name: "list_customer_entitlements",
        arguments: {},
      });
      expect(allCustomersRes.isError).toBeFalsy();
      expect(parseToolTextPayload(allCustomersRes).count).toBe(4);

      const acmeRes = await client.callTool({
        name: "list_customer_entitlements",
        arguments: { customer_id: "CUST-ACME" },
      });
      expect(acmeRes.isError).toBeFalsy();
      const acmePayload = parseToolTextPayload(acmeRes);
      expect(acmePayload.count).toBe(1);
      expect((acmePayload.entitlements as Array<Record<string, unknown>>)[0]?.sla_tier).toBe(
        "enterprise"
      );

      // Tool 3: search_runbooks
      const runbookRes = await client.callTool({
        name: "search_runbooks",
        arguments: { query: "clock skew", service: "identity-gateway" },
      });
      expect(runbookRes.isError).toBeFalsy();
      const runbookPayload = parseToolTextPayload(runbookRes);
      expect(runbookPayload.count).toBe(1);
      expect((runbookPayload.results as Array<Record<string, unknown>>)[0]).toMatchObject({
        runbook_id: "RB-AUTH-04",
        service: "identity-gateway",
        last_verified: "2026-10-29",
      });

      // Tool 4: create_escalation_ticket + idempotent replay
      const escArgs = {
        incident_id: "INC-1042",
        severity: "sev1",
        reason: "Primary egress pool saturated for enterprise tenant",
        idempotency_key: "http-idem-1042",
      };
      const firstEsc = await client.callTool({
        name: "create_escalation_ticket",
        arguments: escArgs,
      });
      expect(firstEsc.isError).toBeFalsy();
      const firstEscPayload = parseToolTextPayload(firstEsc);
      expect(firstEscPayload.idempotent_replay).toBe(false);
      const createdTicket = firstEscPayload.ticket as Record<string, unknown>;
      expect(createdTicket.ticket_id).toBe("ESC-1001");
      expect(createdTicket.audit_timestamp).toEqual(expect.any(String));

      const replayEsc = await client.callTool({
        name: "create_escalation_ticket",
        arguments: escArgs,
      });
      expect(replayEsc.isError).toBeFalsy();
      const replayEscPayload = parseToolTextPayload(replayEsc);
      expect(replayEscPayload.idempotent_replay).toBe(true);
      expect(replayEscPayload.ticket).toEqual(createdTicket);

      // Tool 4 conflict check
      const conflictEsc = await client.callTool({
        name: "create_escalation_ticket",
        arguments: {
          ...escArgs,
          severity: "sev2",
        },
      });
      expect(conflictEsc.isError).toBe(true);
      expect((parseToolTextPayload(conflictEsc).error as Record<string, unknown>).code).toBe(
        "IDEMPOTENCY_CONFLICT"
      );

      // Strict schema check: unknown properties are rejected at the MCP SDK boundary
      const strictRejection = await client.callTool({
        name: "create_escalation_ticket",
        arguments: {
          ...escArgs,
          idempotency_key: "http-idem-strict-check",
          unexpected_field: "should-be-rejected",
        },
      });
      expect(strictRejection.isError).toBe(true);
    } finally {
      await client.close();
    }

    // DNS-rebinding Origin protection: untrusted browser Origin -> 403, loopback Origin -> allowed
    const blockedOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Origin: "http://attacker.example:8080",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(blockedOrigin.status).toBe(403);

    const loopbackOrigin = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Origin: "http://localhost:6274",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "inspector-test", version: "1.0.0" },
        },
      }),
    });
    expect(loopbackOrigin.status).toBe(200);

    // Stateless GET /mcp and DELETE /mcp return 405
    const getMcp = await fetch(`${baseUrl}/mcp`);
    expect(getMcp.status).toBe(405);
    expect(getMcp.headers.get("allow")).toBe("POST");

    const deleteMcp = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
    expect(deleteMcp.status).toBe(405);

    // Malformed JSON returns 400 with JSON-RPC -32700
    const malformed = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{bad-json",
    });
    expect(malformed.status).toBe(400);
    const malformedBody = (await malformed.json()) as { error?: { code?: number } };
    expect(malformedBody.error?.code).toBe(-32700);
  });

  it("enforces Bearer token on /mcp when MCP_API_KEY is set while keeping /healthz public", async () => {
    const secret = "test-synthetic-bearer-secret-9f2a";
    const { baseUrl } = await startTestServer(secret);

    // /healthz stays public
    const healthRes = await fetch(`${baseUrl}/healthz`);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toMatchObject({
      status: "ok",
      auth_enabled: true,
    });

    // Missing auth header -> 401
    const noAuthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(noAuthRes.status).toBe(401);
    expect(noAuthRes.headers.get("www-authenticate")).toContain("Bearer");

    // Wrong auth header -> 401
    const wrongAuthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrongAuthRes.status).toBe(401);

    // Valid Bearer token via official MCP SDK Client succeeds
    const client = new Client({ name: "auth-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${secret}`,
        },
      },
    });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(4);
    } finally {
      await client.close();
    }
  });

  it("logs structured http_request metadata for 2xx and 4xx responses without leaking Authorization secrets", async () => {
    const secret = "super-secret-bearer-token-do-not-log-7712";
    const logLines: string[] = [];
    const { baseUrl } = await startTestServer(secret, (line) => logLines.push(line));

    // 1. Authenticated 200 tools/list
    const okRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${secret}`,
        "MCP-Protocol-Version": "2025-03-26",
        "User-Agent": "CopilotStudio-Test/1.0",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 42, method: "tools/list", params: {} }),
    });
    expect(okRes.status).toBe(200);
    await okRes.text();

    // 2. Unauthenticated 401
    const unauthRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 43, method: "tools/list", params: {} }),
    });
    expect(unauthRes.status).toBe(401);
    await unauthRes.text();

    // 3. SDK-level 400 (unsupported protocol version) to confirm ServerResponse capture
    const badProtoRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${secret}`,
        "MCP-Protocol-Version": "1999-01-01",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 44, method: "tools/list", params: {} }),
    });
    expect(badProtoRes.status).toBe(400);
    await badProtoRes.text();

    // 4. Express body-parser 400 (malformed JSON)
    const badJsonRes = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${secret}`,
      },
      body: "{not-json",
    });
    expect(badJsonRes.status).toBe(400);
    await badJsonRes.text();

    // Secret and Authorization header value must NEVER appear anywhere in logs
    expect(logLines.length).toBe(4);
    for (const line of logLines) {
      expect(line).not.toContain(secret);
      expect(line).not.toContain(`Bearer ${secret}`);
      expect(line.toLowerCase()).not.toContain('"authorization"');
    }

    const entries = logLines.map((l) => JSON.parse(l) as Record<string, unknown>);

    expect(entries[0]).toMatchObject({
      event: "http_request",
      method: "POST",
      path: "/mcp",
      status: 200,
      has_auth_header: true,
      mcp_protocol_version: "2025-03-26",
      user_agent: "CopilotStudio-Test/1.0",
      rpc_method: "tools/list",
      rpc_id: 42,
    });
    expect(entries[0]?.error_preview).toBeUndefined();
    expect(typeof entries[0]?.duration_ms).toBe("number");

    expect(entries[1]).toMatchObject({
      event: "http_request",
      method: "POST",
      path: "/mcp",
      status: 401,
      has_auth_header: false,
      rpc_method: "tools/list",
      rpc_id: 43,
    });
    expect(String(entries[1]?.error_preview)).toContain("unauthorized");

    expect(entries[2]).toMatchObject({
      event: "http_request",
      method: "POST",
      path: "/mcp",
      status: 400,
      has_auth_header: true,
      mcp_protocol_version: "1999-01-01",
      rpc_method: "tools/list",
      rpc_id: 44,
    });
    expect(String(entries[2]?.error_preview)).toContain("Unsupported protocol version");
    expect(String(entries[2]?.error_preview).length).toBeLessThanOrEqual(300);

    expect(entries[3]).toMatchObject({
      event: "http_request",
      method: "POST",
      path: "/mcp",
      status: 400,
      has_auth_header: true,
      rpc_method: null,
      rpc_id: null,
    });
    expect(String(entries[3]?.error_preview)).toContain("Parse error");
  });
});
