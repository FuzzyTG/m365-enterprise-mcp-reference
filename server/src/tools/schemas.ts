import { z } from "zod";

export const GetIncidentInputShape = {
  incident_id: z
    .string()
    .trim()
    .min(1, "incident_id is required")
    .regex(/^INC-\d+$/i, "incident_id must match pattern INC-<digits> (e.g., INC-1042)")
    .describe("Unique NovaDesk incident identifier (e.g., INC-1042)."),
  caller_role: z
    .enum(["viewer", "oncall_engineer"])
    .default("viewer")
    .describe(
      "Caller role used for deterministic source-layer ACL field filtering. Defaults to 'viewer'."
    ),
};

export const GetIncidentInputSchema = z.object(GetIncidentInputShape).strict();
export type GetIncidentInput = z.infer<typeof GetIncidentInputSchema>;

export const ListCustomerEntitlementsInputShape = {
  customer_id: z
    .string()
    .trim()
    .min(1, "customer_id cannot be empty when provided")
    .regex(/^CUST-[A-Z0-9-]+$/i, "customer_id must match pattern CUST-<ID> (e.g., CUST-ACME)")
    .optional()
    .describe("Optional customer identifier (e.g., CUST-ACME). Omit to list all customers."),
};

export const ListCustomerEntitlementsInputSchema = z
  .object(ListCustomerEntitlementsInputShape)
  .strict();
export type ListCustomerEntitlementsInput = z.infer<typeof ListCustomerEntitlementsInputSchema>;

export const SearchRunbooksInputShape = {
  query: z
    .string()
    .trim()
    .min(1, "query is required")
    .max(200, "query must be 200 characters or fewer")
    .describe("Search terms to match against runbook titles, tags, services, and content."),
  service: z
    .string()
    .trim()
    .min(1, "service cannot be empty when provided")
    .max(80, "service must be 80 characters or fewer")
    .optional()
    .describe("Optional NovaDesk service name filter (e.g., event-ingest, billing-engine)."),
};

export const SearchRunbooksInputSchema = z.object(SearchRunbooksInputShape).strict();
export type SearchRunbooksInput = z.infer<typeof SearchRunbooksInputSchema>;

export const CreateEscalationTicketInputShape = {
  incident_id: z
    .string()
    .trim()
    .min(1, "incident_id is required")
    .regex(/^INC-\d+$/i, "incident_id must match pattern INC-<digits> (e.g., INC-1042)")
    .describe("Existing NovaDesk incident identifier to escalate."),
  severity: z
    .enum(["sev1", "sev2", "sev3"])
    .describe("Escalation severity level (sev1, sev2, or sev3)."),
  reason: z
    .string()
    .trim()
    .min(5, "reason must be at least 5 characters")
    .max(500, "reason must be 500 characters or fewer")
    .describe("Concise operational reason for escalating the incident."),
  idempotency_key: z
    .string()
    .trim()
    .min(4, "idempotency_key must be at least 4 characters")
    .max(128, "idempotency_key must be 128 characters or fewer")
    .regex(
      /^[A-Za-z0-9._:-]+$/,
      "idempotency_key may only contain letters, digits, '.', '_', ':', or '-'"
    )
    .describe("Client-supplied key guaranteeing deterministic idempotent ticket creation."),
};

export const CreateEscalationTicketInputSchema = z
  .object(CreateEscalationTicketInputShape)
  .strict();
export type CreateEscalationTicketInput = z.infer<typeof CreateEscalationTicketInputSchema>;
