import { describe, expect, it } from "vitest";
import { NovaDeskStore } from "../src/data/store.js";
import {
  handleCreateEscalationTicket,
  handleGetIncident,
  handleListCustomerEntitlements,
  handleSearchRunbooks,
} from "../src/tools/handlers.js";
import {
  CreateEscalationTicketInputSchema,
  GetIncidentInputSchema,
  ListCustomerEntitlementsInputSchema,
  SearchRunbooksInputSchema,
} from "../src/tools/schemas.js";

describe("get_incident", () => {
  it("defaults caller_role to viewer and strips sensitive fields", () => {
    const store = new NovaDeskStore();
    const input = GetIncidentInputSchema.parse({ incident_id: "INC-1042" });
    expect(input.caller_role).toBe("viewer");

    const result = handleGetIncident(store, input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const incident = result.data.incident;
    expect(incident.incident_id).toBe("INC-1042");
    expect(incident.access_scope).toBe("viewer");
    expect("internal_postmortem_notes" in incident).toBe(false);
    expect("customer_contact_email" in incident).toBe(false);

    const serialized = JSON.stringify(incident);
    expect(serialized).not.toContain("acmerobotics.example");
    expect(serialized).not.toContain("v4.18.2");
  });

  it("includes internal_postmortem_notes and customer_contact_email for oncall_engineer", () => {
    const store = new NovaDeskStore();
    const input = GetIncidentInputSchema.parse({
      incident_id: "inc-1042",
      caller_role: "oncall_engineer",
    });

    const result = handleGetIncident(store, input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.incident.access_scope).toBe("oncall_engineer");
    if (result.data.incident.access_scope === "oncall_engineer") {
      expect(result.data.incident.internal_postmortem_notes).toContain("v4.18.2");
      expect(result.data.incident.customer_contact_email).toBe(
        "ops-escalation@acmerobotics.example"
      );
    }
  });

  it("returns INCIDENT_NOT_FOUND for unknown incidents and rejects malformed IDs", () => {
    const store = new NovaDeskStore();
    const input = GetIncidentInputSchema.parse({ incident_id: "INC-9999" });
    const result = handleGetIncident(store, input);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("INCIDENT_NOT_FOUND");
    }

    expect(() => GetIncidentInputSchema.parse({ incident_id: "BAD-ID" })).toThrow();
    expect(() =>
      GetIncidentInputSchema.parse({ incident_id: "INC-1042", caller_role: "admin" })
    ).toThrow();
  });
});

describe("list_customer_entitlements", () => {
  it("lists all customers when customer_id is omitted", () => {
    const store = new NovaDeskStore();
    const input = ListCustomerEntitlementsInputSchema.parse({});
    const result = handleListCustomerEntitlements(store, input);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.count).toBeGreaterThanOrEqual(4);
    expect(result.data.entitlements.some((c) => c.customer_id === "CUST-ACME")).toBe(true);
  });

  it("filters by customer_id and returns CUSTOMER_NOT_FOUND when missing", () => {
    const store = new NovaDeskStore();
    const found = handleListCustomerEntitlements(
      store,
      ListCustomerEntitlementsInputSchema.parse({ customer_id: "cust-helios" })
    );
    expect(found.ok).toBe(true);
    if (found.ok) {
      expect(found.data.count).toBe(1);
      expect(found.data.entitlements[0]?.sla_tier).toBe("enterprise");
    }

    const missing = handleListCustomerEntitlements(
      store,
      ListCustomerEntitlementsInputSchema.parse({ customer_id: "CUST-UNKNOWN" })
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe("CUSTOMER_NOT_FOUND");
    }
  });
});

describe("search_runbooks", () => {
  it("matches by query and optional service filter with stable IDs and snippets", () => {
    const store = new NovaDeskStore();
    const result = handleSearchRunbooks(
      store,
      SearchRunbooksInputSchema.parse({ query: "webhook retry", service: "event-ingest" })
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.data.count).toBe(1);
    expect(result.data.results[0]).toMatchObject({
      runbook_id: "RB-INGEST-01",
      service: "event-ingest",
      last_verified: "2026-10-18",
    });
    expect(result.data.results[0]?.snippet.length).toBeGreaterThan(20);
  });

  it("returns empty results when service filter excludes matches", () => {
    const store = new NovaDeskStore();
    const result = handleSearchRunbooks(
      store,
      SearchRunbooksInputSchema.parse({ query: "webhook", service: "billing-engine" })
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.count).toBe(0);
      expect(result.data.results).toEqual([]);
    }
  });
});

describe("create_escalation_ticket", () => {
  it("creates a ticket and replays deterministically for identical idempotency_key", async () => {
    const store = new NovaDeskStore();
    const input = CreateEscalationTicketInputSchema.parse({
      incident_id: "INC-1042",
      severity: "sev1",
      reason: "Customer SLA breach imminent for eu-west-1 webhook delivery",
      idempotency_key: "esc-key-1042-a",
    });

    const first = await handleCreateEscalationTicket(store, input, new Date("2026-11-04T09:00:00Z"));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotent_replay).toBe(false);
    expect(first.data.ticket.ticket_id).toBe("ESC-1001");
    expect(first.data.ticket.audit_timestamp).toBe("2026-11-04T09:00:00.000Z");

    const replay = await handleCreateEscalationTicket(
      store,
      input,
      new Date("2026-11-04T09:05:00Z")
    );
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    expect(replay.data.idempotent_replay).toBe(true);
    expect(replay.data.ticket).toEqual(first.data.ticket);
  });

  it("rejects conflicting payload reuse of an existing idempotency_key", async () => {
    const store = new NovaDeskStore();
    const base = CreateEscalationTicketInputSchema.parse({
      incident_id: "INC-1042",
      severity: "sev1",
      reason: "Initial escalation reason",
      idempotency_key: "esc-key-conflict",
    });
    const created = await handleCreateEscalationTicket(store, base);
    expect(created.ok).toBe(true);

    const conflicting = CreateEscalationTicketInputSchema.parse({
      incident_id: "INC-1042",
      severity: "sev2",
      reason: "Different severity with same key",
      idempotency_key: "esc-key-conflict",
    });
    const conflictResult = await handleCreateEscalationTicket(store, conflicting);
    expect(conflictResult.ok).toBe(false);
    if (!conflictResult.ok) {
      expect(conflictResult.code).toBe("IDEMPOTENCY_CONFLICT");
    }
  });

  it("returns INCIDENT_NOT_FOUND for nonexistent incident and enforces strict Zod input", async () => {
    const store = new NovaDeskStore();
    const missing = await handleCreateEscalationTicket(
      store,
      CreateEscalationTicketInputSchema.parse({
        incident_id: "INC-4040",
        severity: "sev2",
        reason: "Escalating missing incident",
        idempotency_key: "esc-key-missing",
      })
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.code).toBe("INCIDENT_NOT_FOUND");
    }

    expect(() =>
      CreateEscalationTicketInputSchema.parse({
        incident_id: "INC-1042",
        severity: "sev9",
        reason: "Invalid severity",
        idempotency_key: "esc-key-bad",
      })
    ).toThrow();
  });
});
