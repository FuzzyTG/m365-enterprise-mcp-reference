import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { NovaDeskStore } from "../data/store.js";
import type { VerifiedCallerContext } from "../http/entraAuth.js";
import {
  handleCreateEscalationTicket,
  handleGetIncident,
  handleListCustomerEntitlements,
  handleSearchRunbooks,
  type ToolHandlerResult,
} from "../tools/handlers.js";
import {
  CreateEscalationTicketInputSchema,
  GetIncidentInputSchema,
  ListCustomerEntitlementsInputSchema,
  SearchRunbooksInputSchema,
} from "../tools/schemas.js";

export const SERVER_NAME = "novadesk-cloudops-mcp";
export const SERVER_VERSION = "1.0.0";

function formatToolResult<T extends Record<string, unknown>>(
  result: ToolHandlerResult<T>
): CallToolResult {
  if (!result.ok) {
    const errorPayload: Record<string, unknown> = {
      error: {
        code: result.code,
        message: result.message,
      },
      ...(result.details ?? {}),
    };
    return {
      isError: true,
      content: [{ type: "text", text: JSON.stringify(errorPayload, null, 2) }],
      structuredContent: errorPayload,
    };
  }

  return {
    content: [{ type: "text", text: JSON.stringify(result.data, null, 2) }],
    structuredContent: result.data,
  };
}

export function createMcpServer(
  store: NovaDeskStore,
  callerContext?: VerifiedCallerContext
): McpServer {
  const server = new McpServer({
    name: SERVER_NAME,
    version: SERVER_VERSION,
  });

  server.registerTool(
    "get_incident",
    {
      title: "Get NovaDesk Incident",
      description:
        "Fetch a NovaDesk CloudOps incident by incident_id with deterministic caller_role field filtering. 'viewer' (default) never receives internal_postmortem_notes or customer_contact_email. When Entra ID auth is enabled, role is derived strictly from verified JWT claims.",
      inputSchema: GetIncidentInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      return formatToolResult(handleGetIncident(store, args, callerContext));
    }
  );

  server.registerTool(
    "list_customer_entitlements",
    {
      title: "List Customer Entitlements",
      description:
        "List SLA tier, support hours, response targets, and active modules for a NovaDesk customer_id, or all synthetic customers when omitted.",
      inputSchema: ListCustomerEntitlementsInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      return formatToolResult(handleListCustomerEntitlements(store, args, callerContext));
    }
  );

  server.registerTool(
    "search_runbooks",
    {
      title: "Search Operations Runbooks",
      description:
        "Search NovaDesk CloudOps runbooks by query and optional service filter, returning concise snippets with stable runbook IDs, titles, and last-verified dates.",
      inputSchema: SearchRunbooksInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      return formatToolResult(handleSearchRunbooks(store, args, callerContext));
    }
  );

  server.registerTool(
    "create_escalation_ticket",
    {
      title: "Create Escalation Ticket",
      description:
        "Create an escalation ticket for an existing NovaDesk incident with deterministic idempotency_key deduplication and an audit timestamp. Requires NovaDesk.OnCall role when Entra ID auth is enabled.",
      inputSchema: CreateEscalationTicketInputSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => {
      return formatToolResult(
        await handleCreateEscalationTicket(store, args, undefined, callerContext)
      );
    }
  );

  return server;
}
