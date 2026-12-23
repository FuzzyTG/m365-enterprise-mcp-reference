import type {
  CallerRole,
  CustomerEntitlement,
  EscalationTicket,
  IncidentRecord,
  NovaDeskStore,
} from "../data/store.js";
import type { VerifiedCallerContext } from "../http/entraAuth.js";
import type {
  CreateEscalationTicketInput,
  GetIncidentInput,
  ListCustomerEntitlementsInput,
  SearchRunbooksInput,
} from "./schemas.js";

export type ToolHandlerResult<T extends Record<string, unknown>> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; details?: Record<string, unknown> };

export type AuthOutputMetadata = {
  readonly auth_source?: "entra_jwt";
  readonly verified_role?: CallerRole;
  readonly caller_oid?: string;
};

function buildAuthMetadata(callerContext?: VerifiedCallerContext): AuthOutputMetadata {
  if (!callerContext) {
    return {};
  }
  return {
    auth_source: callerContext.auth_source,
    verified_role: callerContext.verified_role,
    caller_oid: callerContext.caller_oid,
  };
}

export interface ViewerIncidentView {
  readonly incident_id: string;
  readonly title: string;
  readonly severity: IncidentRecord["severity"];
  readonly status: IncidentRecord["status"];
  readonly service: string;
  readonly region: string;
  readonly customer_id: string;
  readonly opened_at: string;
  readonly updated_at: string;
  readonly summary: string;
  readonly mitigation_status: string;
  readonly access_scope: "viewer";
}

export interface OncallIncidentView extends Omit<ViewerIncidentView, "access_scope"> {
  readonly internal_postmortem_notes: string;
  readonly customer_contact_email: string;
  readonly access_scope: "oncall_engineer";
}

export type FilteredIncidentView = ViewerIncidentView | OncallIncidentView;

/**
 * Deterministic source-layer ACL field whitelist.
 * Using an explicit allowlist guarantees sensitive fields can never leak to `viewer`
 * even if new internal fields are added to `IncidentRecord` in the future.
 */
function projectIncidentForRole(
  record: IncidentRecord,
  role: CallerRole
): FilteredIncidentView {
  const viewerFields = {
    incident_id: record.incident_id,
    title: record.title,
    severity: record.severity,
    status: record.status,
    service: record.service,
    region: record.region,
    customer_id: record.customer_id,
    opened_at: record.opened_at,
    updated_at: record.updated_at,
    summary: record.summary,
    mitigation_status: record.mitigation_status,
  };

  if (role === "oncall_engineer") {
    return {
      ...viewerFields,
      internal_postmortem_notes: record.internal_postmortem_notes,
      customer_contact_email: record.customer_contact_email,
      access_scope: "oncall_engineer",
    };
  }

  return {
    ...viewerFields,
    access_scope: "viewer",
  };
}

export function handleGetIncident(
  store: NovaDeskStore,
  input: GetIncidentInput,
  callerContext?: VerifiedCallerContext
): ToolHandlerResult<{ incident: FilteredIncidentView } & AuthOutputMetadata> {
  const record = store.getIncidentById(input.incident_id);
  if (!record) {
    return {
      ok: false,
      code: "INCIDENT_NOT_FOUND",
      message: `Incident '${input.incident_id.toUpperCase()}' was not found in NovaDesk CloudOps.`,
    };
  }

  // Confused-deputy defense: when Entra JWT auth is active, ALWAYS use JWT-derived verified_role
  // and completely ignore any LLM-supplied caller_role argument.
  const role: CallerRole = callerContext
    ? callerContext.verified_role
    : (input.caller_role ?? "viewer");

  return {
    ok: true,
    data: {
      incident: projectIncidentForRole(record, role),
      ...buildAuthMetadata(callerContext),
    },
  };
}

export function handleListCustomerEntitlements(
  store: NovaDeskStore,
  input: ListCustomerEntitlementsInput,
  callerContext?: VerifiedCallerContext
): ToolHandlerResult<{ count: number; entitlements: CustomerEntitlement[] } & AuthOutputMetadata> {
  const authMeta = buildAuthMetadata(callerContext);

  if (input.customer_id) {
    const entitlement = store.getEntitlementByCustomerId(input.customer_id);
    if (!entitlement) {
      return {
        ok: false,
        code: "CUSTOMER_NOT_FOUND",
        message: `Customer '${input.customer_id.toUpperCase()}' was not found.`,
      };
    }
    return {
      ok: true,
      data: {
        count: 1,
        entitlements: [entitlement],
        ...authMeta,
      },
    };
  }

  const all = store.listAllEntitlements();
  return {
    ok: true,
    data: {
      count: all.length,
      entitlements: all,
      ...authMeta,
    },
  };
}

export interface RunbookSearchResultItem {
  readonly runbook_id: string;
  readonly title: string;
  readonly service: string;
  readonly last_verified: string;
  readonly snippet: string;
}

function buildConciseSnippet(content: string, terms: string[], maxLength = 180): string {
  if (content.length <= maxLength) {
    return content;
  }

  const lower = content.toLowerCase();
  let matchIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
      matchIndex = idx;
    }
  }

  const start = matchIndex > 40 ? Math.max(0, matchIndex - 40) : 0;
  const end = Math.min(content.length, start + maxLength);
  const prefix = start > 0 ? "..." : "";
  const suffix = end < content.length ? "..." : "";
  return `${prefix}${content.slice(start, end).trim()}${suffix}`;
}

export function handleSearchRunbooks(
  store: NovaDeskStore,
  input: SearchRunbooksInput,
  callerContext?: VerifiedCallerContext
): ToolHandlerResult<
  {
    query: string;
    service_filter: string | null;
    count: number;
    results: RunbookSearchResultItem[];
  } & AuthOutputMetadata
> {
  const normalizedService = input.service?.toLowerCase() ?? null;
  const terms = input.query
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  const matched = store
    .listAllRunbooks()
    .filter((rb) => {
      if (normalizedService && rb.service.toLowerCase() !== normalizedService) {
        return false;
      }
      const haystack = `${rb.runbook_id} ${rb.title} ${rb.service} ${rb.tags.join(" ")} ${rb.content}`.toLowerCase();
      return terms.every((term) => haystack.includes(term));
    })
    .map(
      (rb): RunbookSearchResultItem => ({
        runbook_id: rb.runbook_id,
        title: rb.title,
        service: rb.service,
        last_verified: rb.last_verified,
        snippet: buildConciseSnippet(rb.content, terms),
      })
    );

  return {
    ok: true,
    data: {
      query: input.query,
      service_filter: normalizedService,
      count: matched.length,
      results: matched,
      ...buildAuthMetadata(callerContext),
    },
  };
}

function matchesEscalationInput(
  existing: EscalationTicket,
  incidentId: string,
  input: CreateEscalationTicketInput
): boolean {
  return (
    existing.incident_id === incidentId &&
    existing.severity === input.severity &&
    existing.reason === input.reason
  );
}

export async function handleCreateEscalationTicket(
  store: NovaDeskStore,
  input: CreateEscalationTicketInput,
  now?: Date,
  callerContext?: VerifiedCallerContext
): Promise<
  ToolHandlerResult<
    { ticket: EscalationTicket; idempotent_replay: boolean } & AuthOutputMetadata
  >
> {
  const authMeta = buildAuthMetadata(callerContext);

  if (callerContext && callerContext.verified_role !== "oncall_engineer") {
    return {
      ok: false,
      code: "FORBIDDEN_ROLE",
      message:
        "Creating escalation tickets requires the 'oncall_engineer' role (NovaDesk.OnCall). Verified role: 'viewer'.",
      details: {
        auth_source: callerContext.auth_source,
        verified_role: callerContext.verified_role,
        caller_oid: callerContext.caller_oid,
      },
    };
  }

  const normalizedIncidentId = input.incident_id.toUpperCase();
  const incident = store.getIncidentById(normalizedIncidentId);
  if (!incident) {
    return {
      ok: false,
      code: "INCIDENT_NOT_FOUND",
      message: `Cannot escalate unknown incident '${normalizedIncidentId}'.`,
    };
  }

  const existing = await store.getEscalationByIdempotencyKey(input.idempotency_key);
  if (existing) {
    if (!matchesEscalationInput(existing, incident.incident_id, input)) {
      return {
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        message: `Idempotency key '${input.idempotency_key}' was already used with different escalation parameters.`,
      };
    }

    return {
      ok: true,
      data: {
        ticket: existing,
        idempotent_replay: true,
        ...authMeta,
      },
    };
  }

  const candidate: EscalationTicket = {
    ticket_id: store.generateTicketId(),
    incident_id: incident.incident_id,
    severity: input.severity,
    reason: input.reason,
    idempotency_key: input.idempotency_key,
    status: "open",
    audit_timestamp: (now ?? new Date()).toISOString(),
    ...(callerContext ? { created_by_oid: callerContext.caller_oid } : {}),
  };

  const insertResult = await store.tryInsertEscalationTicket(candidate);
  if (insertResult.status === "exists") {
    if (!matchesEscalationInput(insertResult.record, incident.incident_id, input)) {
      return {
        ok: false,
        code: "IDEMPOTENCY_CONFLICT",
        message: `Idempotency key '${input.idempotency_key}' was already used with different escalation parameters.`,
      };
    }

    return {
      ok: true,
      data: {
        ticket: insertResult.record,
        idempotent_replay: true,
        ...authMeta,
      },
    };
  }

  return {
    ok: true,
    data: {
      ticket: insertResult.record,
      idempotent_replay: false,
      ...authMeta,
    },
  };
}
