import { randomUUID } from "node:crypto";
import {
  InMemoryIdempotencyStore,
  type IdempotencyBackend,
  type IdempotencyStore,
  type TryInsertResult,
} from "./idempotency.js";

export type IncidentSeverity = "sev1" | "sev2" | "sev3" | "sev4";
export type IncidentStatus = "investigating" | "identified" | "monitoring" | "resolved";
export type CallerRole = "viewer" | "oncall_engineer";
export type EscalationSeverity = "sev1" | "sev2" | "sev3";

export interface IncidentRecord {
  readonly incident_id: string;
  readonly title: string;
  readonly severity: IncidentSeverity;
  readonly status: IncidentStatus;
  readonly service: string;
  readonly region: string;
  readonly customer_id: string;
  readonly opened_at: string;
  readonly updated_at: string;
  readonly summary: string;
  readonly mitigation_status: string;
  readonly internal_postmortem_notes: string;
  readonly customer_contact_email: string;
}

export interface CustomerEntitlement {
  readonly customer_id: string;
  readonly customer_name: string;
  readonly sla_tier: "enterprise" | "business" | "starter";
  readonly support_hours: string;
  readonly response_target_minutes: number;
  readonly active_modules: readonly string[];
}

export interface RunbookRecord {
  readonly runbook_id: string;
  readonly title: string;
  readonly service: string;
  readonly last_verified: string;
  readonly tags: readonly string[];
  readonly content: string;
}

export interface EscalationTicket {
  readonly ticket_id: string;
  readonly incident_id: string;
  readonly severity: EscalationSeverity;
  readonly reason: string;
  readonly idempotency_key: string;
  readonly status: "open";
  readonly audit_timestamp: string;
  readonly created_by_oid?: string;
}

const INITIAL_INCIDENTS: readonly IncidentRecord[] = [
  {
    incident_id: "INC-1042",
    title: "Webhook delivery latency spike in eu-west-1",
    severity: "sev1",
    status: "identified",
    service: "event-ingest",
    region: "eu-west-1",
    customer_id: "CUST-ACME",
    opened_at: "2026-11-04T08:12:00Z",
    updated_at: "2026-11-04T08:47:00Z",
    summary:
      "Outbound webhook dispatch p99 latency exceeded 14s after a retry burst from partition shard-07.",
    mitigation_status:
      "Traffic shifted to secondary egress pool; backlog draining at 12k events/min.",
    internal_postmortem_notes:
      "Root cause traced to missing jitter on exponential backoff in worker release v4.18.2; rollback approved by SRE lead.",
    customer_contact_email: "ops-escalation@acmerobotics.example",
  },
  {
    incident_id: "INC-1043",
    title: "Invoice PDF rendering queue backlog",
    severity: "sev2",
    status: "monitoring",
    service: "billing-engine",
    region: "us-east-1",
    customer_id: "CUST-HELIOS",
    opened_at: "2026-11-04T05:30:00Z",
    updated_at: "2026-11-04T07:55:00Z",
    summary:
      "Monthly batch billing triggered 4x normal PDF generation volume, delaying invoice delivery by 22 minutes.",
    mitigation_status:
      "Autoscaler ceiling raised from 16 to 40 workers; queue depth back below 200 jobs.",
    internal_postmortem_notes:
      "Headless renderer container memory limit was 512Mi causing intermittent OOMKills under large multi-currency statements.",
    customer_contact_email: "finance-ops@heliosbiolabs.example",
  },
  {
    incident_id: "INC-1044",
    title: "Custom field search index lag",
    severity: "sev3",
    status: "investigating",
    service: "search-index",
    region: "us-west-2",
    customer_id: "CUST-ORBITAL",
    opened_at: "2026-11-04T09:05:00Z",
    updated_at: "2026-11-04T09:20:00Z",
    summary:
      "Newly updated custom ticket fields take up to 90 seconds to appear in filtered queue views.",
    mitigation_status:
      "Re-indexing throttled to 60% throughput to protect query latency while inspecting consumer lag.",
    internal_postmortem_notes:
      "Suspected schema mapping bloat from tenant custom-field bulk import; awaiting heap snapshot from search-node-03.",
    customer_contact_email: "platform-oncall@orbitalfreight.example",
  },
  {
    incident_id: "INC-1045",
    title: "SAML SSO login failures due to assertion clock skew",
    severity: "sev2",
    status: "resolved",
    service: "identity-gateway",
    region: "eu-central-1",
    customer_id: "CUST-VERDANT",
    opened_at: "2026-11-03T16:10:00Z",
    updated_at: "2026-11-03T17:02:00Z",
    summary:
      "Interactive SSO logins returned HTTP 401 for approximately 18 minutes when IdP assertions drifted past tolerance.",
    mitigation_status:
      "Clock skew tolerance adjusted to 120 seconds and NTP sync verified across all gateway pods.",
    internal_postmortem_notes:
      "Config drift occurred when regional helm override omitted clockSkewSeconds during certificate rotation.",
    customer_contact_email: "noc@verdantgrid.example",
  },
];

const INITIAL_ENTITLEMENTS: readonly CustomerEntitlement[] = [
  {
    customer_id: "CUST-ACME",
    customer_name: "Acme Robotics",
    sla_tier: "enterprise",
    support_hours: "24x7x365",
    response_target_minutes: 15,
    active_modules: ["incident-hub", "event-ingest", "sso-enterprise", "audit-stream"],
  },
  {
    customer_id: "CUST-HELIOS",
    customer_name: "Helios BioLabs",
    sla_tier: "enterprise",
    support_hours: "24x7x365",
    response_target_minutes: 30,
    active_modules: ["incident-hub", "billing-engine", "compliance-vault"],
  },
  {
    customer_id: "CUST-ORBITAL",
    customer_name: "Orbital Freight",
    sla_tier: "business",
    support_hours: "Mon-Fri 06:00-22:00 UTC",
    response_target_minutes: 60,
    active_modules: ["incident-hub", "search-index", "webhook-relay"],
  },
  {
    customer_id: "CUST-VERDANT",
    customer_name: "Verdant Grid",
    sla_tier: "starter",
    support_hours: "Mon-Fri 09:00-18:00 UTC",
    response_target_minutes: 240,
    active_modules: ["incident-hub", "identity-gateway"],
  },
];

const INITIAL_RUNBOOKS: readonly RunbookRecord[] = [
  {
    runbook_id: "RB-INGEST-01",
    title: "Mitigating Event Ingest Webhook Retry Storms",
    service: "event-ingest",
    last_verified: "2026-10-18",
    tags: ["webhooks", "latency", "egress", "backoff", "retry"],
    content:
      "Check partition consumer lag on shard metrics. If retry queue exceeds 50k messages, shift outbound traffic to the secondary egress pool, enable jittered exponential backoff, and verify p99 dispatch latency drops below 1.5s before re-enabling primary workers.",
  },
  {
    runbook_id: "RB-BILLING-02",
    title: "Draining Billing Engine PDF Renderer Backlogs",
    service: "billing-engine",
    last_verified: "2026-10-09",
    tags: ["billing", "pdf", "queue", "oom", "autoscaler"],
    content:
      "Inspect renderer pod OOMKill counters and queue depth. Raise the HPA maxReplicas ceiling temporarily during month-end batch runs, allocate at least 1Gi memory per renderer pod, and confirm dead-letter queue remains at zero.",
  },
  {
    runbook_id: "RB-SEARCH-03",
    title: "Recovering Search Index Consumer Lag",
    service: "search-index",
    last_verified: "2026-09-27",
    tags: ["search", "indexing", "lag", "custom-fields", "rebalance"],
    content:
      "Verify index writer CPU and heap utilization. Throttle background re-indexing to 60% to preserve live query SLOs, check for oversized custom-field mapping updates, and trigger a rolling consumer group rebalance if partition lag stalls.",
  },
  {
    runbook_id: "RB-AUTH-04",
    title: "Troubleshooting SAML SSO Clock Skew and Certificate Rotation",
    service: "identity-gateway",
    last_verified: "2026-10-29",
    tags: ["saml", "sso", "401", "clock-skew", "certificates"],
    content:
      "Inspect gateway auth logs for NotBefore or NotOnOrAfter rejection codes. Confirm NTP synchronization across gateway pods, validate regional helm clockSkewSeconds is set to 120, and verify active IdP signing certificate thumbprints.",
  },
  {
    runbook_id: "RB-NOTIFY-05",
    title: "Escalation Paging Failover Procedure",
    service: "notification-router",
    last_verified: "2026-10-12",
    tags: ["paging", "escalation", "failover", "sms", "oncall"],
    content:
      "When primary paging provider error rates exceed 2% over 3 minutes, flip the notification-router feature flag to secondary SMS/push carrier, run a synthetic test page to the on-call rotation, and log the failover timestamp in the incident timeline.",
  },
];

export class NovaDeskStore {
  private readonly incidents = new Map<string, IncidentRecord>();
  private readonly entitlements = new Map<string, CustomerEntitlement>();
  private readonly runbooks: readonly RunbookRecord[];
  private readonly idempotencyStore: IdempotencyStore;
  private nextTicketNumber = 1001;

  constructor(idempotencyStore: IdempotencyStore = new InMemoryIdempotencyStore()) {
    for (const incident of INITIAL_INCIDENTS) {
      this.incidents.set(incident.incident_id.toUpperCase(), incident);
    }
    for (const entitlement of INITIAL_ENTITLEMENTS) {
      this.entitlements.set(entitlement.customer_id.toUpperCase(), entitlement);
    }
    this.runbooks = INITIAL_RUNBOOKS;
    this.idempotencyStore = idempotencyStore;
  }

  get idempotencyBackend(): IdempotencyBackend {
    return this.idempotencyStore.backend;
  }

  getIncidentById(incidentId: string): IncidentRecord | undefined {
    return this.incidents.get(incidentId.trim().toUpperCase());
  }

  getEntitlementByCustomerId(customerId: string): CustomerEntitlement | undefined {
    return this.entitlements.get(customerId.trim().toUpperCase());
  }

  listAllEntitlements(): CustomerEntitlement[] {
    return Array.from(this.entitlements.values());
  }

  listAllRunbooks(): readonly RunbookRecord[] {
    return this.runbooks;
  }

  generateTicketId(): string {
    if (this.idempotencyStore.backend === "azure-table") {
      return `ESC-${randomUUID()}`;
    }
    return `ESC-${this.nextTicketNumber++}`;
  }

  async getEscalationByIdempotencyKey(key: string): Promise<EscalationTicket | undefined> {
    return this.idempotencyStore.get(key);
  }

  async tryInsertEscalationTicket(ticket: EscalationTicket): Promise<TryInsertResult> {
    return this.idempotencyStore.tryInsert(ticket.idempotency_key, ticket);
  }
}
