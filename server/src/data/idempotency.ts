import { TableClient, type TableEntity, type TableEntityResult } from "@azure/data-tables";
import type { EscalationSeverity, EscalationTicket } from "./store.js";

export type IdempotencyBackend = "in-memory" | "azure-table";

export type TryInsertResult =
  | { readonly status: "inserted"; readonly record: EscalationTicket }
  | { readonly status: "exists"; readonly record: EscalationTicket };

export interface IdempotencyStore {
  readonly backend: IdempotencyBackend;
  get(key: string): Promise<EscalationTicket | undefined>;
  tryInsert(key: string, record: EscalationTicket): Promise<TryInsertResult>;
}

/**
 * Process-local idempotency store for local development and unit tests.
 * Because check-and-set runs synchronously before yielding, concurrent calls
 * on the same key cannot both insert.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  readonly backend: IdempotencyBackend = "in-memory";
  private readonly records = new Map<string, EscalationTicket>();

  async get(key: string): Promise<EscalationTicket | undefined> {
    return this.records.get(key);
  }

  async tryInsert(key: string, record: EscalationTicket): Promise<TryInsertResult> {
    const existing = this.records.get(key);
    if (existing) {
      return { status: "exists", record: existing };
    }
    this.records.set(key, record);
    return { status: "inserted", record };
  }
}

export interface EscalationTableEntity extends TableEntity<Record<string, unknown>> {
  partitionKey: string;
  rowKey: string;
  ticket_id: string;
  incident_id: string;
  severity: EscalationSeverity;
  reason: string;
  idempotency_key: string;
  status: "open";
  audit_timestamp: string;
  created_by_oid?: string;
}

/** Minimal TableClient subset needed by AzureTableIdempotencyStore (enables clean mocking). */
export interface TableClientLike {
  createTable(): Promise<void>;
  getEntity<T extends object = Record<string, unknown>>(
    partitionKey: string,
    rowKey: string
  ): Promise<TableEntityResult<T>>;
  createEntity<T extends object>(entity: TableEntity<T>): Promise<unknown>;
}

export interface AzureTableIdempotencyOptions {
  readonly connectionString?: string;
  readonly tableName?: string;
  readonly partitionKey?: string;
  /** Optional injected client for deterministic unit tests without live Azure Storage. */
  readonly tableClient?: TableClientLike;
}

const DEFAULT_TABLE_NAME = "NovaDeskIdempotency";
const DEFAULT_PARTITION_KEY = "escalation";

function encodeRowKey(key: string): string {
  // Azure Table Storage forbids '/', '\', '#', '?', and control chars in RowKey.
  // Escape '%' first so encoding is injective, while keeping safe keys human-readable.
  return key.replace(/[%\/\\#?\x00-\x1f\x7f-\x9f]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`
  );
}

function getHttpStatusCode(err: unknown): number | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const statusCode = (err as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

function getAzureErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== "object") {
    return undefined;
  }
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function isNotFoundError(err: unknown): boolean {
  return getHttpStatusCode(err) === 404 || getAzureErrorCode(err) === "ResourceNotFound";
}

function isConflictError(err: unknown): boolean {
  const status = getHttpStatusCode(err);
  const code = getAzureErrorCode(err);
  return status === 409 || code === "EntityAlreadyExists" || code === "TableAlreadyExists";
}

function entityToTicket(entity: Record<string, unknown>): EscalationTicket {
  const base: EscalationTicket = {
    ticket_id: String(entity.ticket_id),
    incident_id: String(entity.incident_id),
    severity: String(entity.severity) as EscalationSeverity,
    reason: String(entity.reason),
    idempotency_key: String(entity.idempotency_key),
    status: "open",
    audit_timestamp: String(entity.audit_timestamp),
  };

  if (typeof entity.created_by_oid === "string" && entity.created_by_oid.length > 0) {
    return {
      ...base,
      created_by_oid: entity.created_by_oid,
    };
  }
  return base;
}

/**
 * Durable idempotency store backed by Azure Table Storage.
 * Uses `createEntity` (atomic 409 Conflict on duplicate PartitionKey/RowKey) so
 * scale-to-zero cold starts and concurrent replicas always replay the winning ticket.
 */
export class AzureTableIdempotencyStore implements IdempotencyStore {
  readonly backend: IdempotencyBackend = "azure-table";
  private readonly client: TableClientLike;
  private readonly partitionKey: string;
  private tableInitPromise: Promise<void> | null = null;

  constructor(options: AzureTableIdempotencyOptions) {
    this.partitionKey = options.partitionKey?.trim() || DEFAULT_PARTITION_KEY;

    if (options.tableClient) {
      this.client = options.tableClient;
    } else {
      const connStr = options.connectionString?.trim();
      if (!connStr) {
        throw new Error(
          "AZURE_TABLE_STORAGE_CONNECTION_STRING is required for AzureTableIdempotencyStore."
        );
      }
      const tableName = options.tableName?.trim() || DEFAULT_TABLE_NAME;
      this.client = TableClient.fromConnectionString(connStr, tableName);
    }
  }

  private ensureTable(): Promise<void> {
    if (!this.tableInitPromise) {
      this.tableInitPromise = this.client.createTable().catch((err: unknown) => {
        if (isConflictError(err)) {
          return;
        }
        // Reset cached promise on transient errors so subsequent calls can retry.
        this.tableInitPromise = null;
        throw err;
      });
    }
    return this.tableInitPromise;
  }

  async get(key: string): Promise<EscalationTicket | undefined> {
    await this.ensureTable();
    try {
      const entity = await this.client.getEntity<EscalationTableEntity>(
        this.partitionKey,
        encodeRowKey(key)
      );
      return entityToTicket(entity as unknown as Record<string, unknown>);
    } catch (err: unknown) {
      if (isNotFoundError(err)) {
        return undefined;
      }
      throw err;
    }
  }

  async tryInsert(key: string, record: EscalationTicket): Promise<TryInsertResult> {
    await this.ensureTable();
    const entity: EscalationTableEntity = {
      partitionKey: this.partitionKey,
      rowKey: encodeRowKey(key),
      ticket_id: record.ticket_id,
      incident_id: record.incident_id,
      severity: record.severity,
      reason: record.reason,
      idempotency_key: record.idempotency_key,
      status: record.status,
      audit_timestamp: record.audit_timestamp,
      ...(record.created_by_oid ? { created_by_oid: record.created_by_oid } : {}),
    };

    try {
      await this.client.createEntity(entity);
      return { status: "inserted", record };
    } catch (err: unknown) {
      if (isConflictError(err)) {
        const existing = await this.get(key);
        if (existing) {
          return { status: "exists", record: existing };
        }
        throw new Error(
          `Idempotency conflict (409) for key '${key}', but existing entity could not be retrieved.`
        );
      }
      throw err;
    }
  }
}
