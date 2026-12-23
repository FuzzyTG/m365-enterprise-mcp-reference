import { describe, expect, it, vi } from "vitest";
import type { TableEntity, TableEntityResult } from "@azure/data-tables";
import {
  AzureTableIdempotencyStore,
  InMemoryIdempotencyStore,
  type TableClientLike,
} from "../src/data/idempotency.js";
import { NovaDeskStore, type EscalationTicket } from "../src/data/store.js";
import { handleCreateEscalationTicket } from "../src/tools/handlers.js";
import { CreateEscalationTicketInputSchema } from "../src/tools/schemas.js";

function createMockTableClient() {
  const rows = new Map<string, Record<string, unknown>>();
  let createTableCalls = 0;

  const client: TableClientLike = {
    async createTable(): Promise<void> {
      createTableCalls += 1;
    },
    async getEntity<T extends object = Record<string, unknown>>(
      partitionKey: string,
      rowKey: string
    ): Promise<TableEntityResult<T>> {
      const entity = rows.get(`${partitionKey}::${rowKey}`);
      if (!entity) {
        const err = Object.assign(new Error("ResourceNotFound"), {
          statusCode: 404,
          code: "ResourceNotFound",
        });
        throw err;
      }
      return entity as TableEntityResult<T>;
    },
    async createEntity<T extends object>(entity: TableEntity<T>): Promise<unknown> {
      const compoundKey = `${entity.partitionKey}::${entity.rowKey}`;
      if (rows.has(compoundKey)) {
        const err = Object.assign(new Error("EntityAlreadyExists"), {
          statusCode: 409,
          code: "EntityAlreadyExists",
        });
        throw err;
      }
      rows.set(compoundKey, { ...entity });
      return {};
    },
  };

  return {
    client,
    rows,
    getCreateTableCalls: () => createTableCalls,
  };
}

describe("IdempotencyStore implementations", () => {
  it("InMemoryIdempotencyStore handles atomic concurrent duplicate inserts without creating two tickets", async () => {
    const idempotency = new InMemoryIdempotencyStore();
    const store = new NovaDeskStore(idempotency);
    const input = CreateEscalationTicketInputSchema.parse({
      incident_id: "INC-1042",
      severity: "sev1",
      reason: "Concurrent duplicate escalation request",
      idempotency_key: "inmem-concurrent-01",
    });

    const [resA, resB] = await Promise.all([
      handleCreateEscalationTicket(store, input, new Date("2026-12-18T10:00:00Z")),
      handleCreateEscalationTicket(store, input, new Date("2026-12-18T10:00:01Z")),
    ]);

    expect(resA.ok).toBe(true);
    expect(resB.ok).toBe(true);
    if (!resA.ok || !resB.ok) return;

    expect(resA.data.ticket).toEqual(resB.data.ticket);
    expect([resA.data.idempotent_replay, resB.data.idempotent_replay].sort()).toEqual([
      false,
      true,
    ]);
  });

  it("AzureTableIdempotencyStore replays across cold starts (new NovaDeskStore instances)", async () => {
    const mock = createMockTableClient();
    const input = CreateEscalationTicketInputSchema.parse({
      incident_id: "INC-1042",
      severity: "sev1",
      reason: "Scale-to-zero durable replay test",
      idempotency_key: "table-coldstart-01",
    });

    // Replica 1 creates the ticket
    const store1 = new NovaDeskStore(new AzureTableIdempotencyStore({ tableClient: mock.client }));
    const first = await handleCreateEscalationTicket(store1, input, new Date("2026-12-18T11:00:00Z"));
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.idempotent_replay).toBe(false);
    expect(first.data.ticket.ticket_id).toMatch(
      /^ESC-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
    );

    // Replica 2 (fresh instance after scale-to-zero) replays the exact same ticket
    const store2 = new NovaDeskStore(new AzureTableIdempotencyStore({ tableClient: mock.client }));
    const second = await handleCreateEscalationTicket(
      store2,
      input,
      new Date("2026-12-18T11:10:00Z")
    );
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.idempotent_replay).toBe(true);
    expect(second.data.ticket).toEqual(first.data.ticket);
  });

  it("AzureTableIdempotencyStore handles atomic 409 Conflict race during createEntity", async () => {
    const winningTicket: EscalationTicket = {
      ticket_id: "ESC-WINNER01",
      incident_id: "INC-1042",
      severity: "sev1",
      reason: "Concurrent replica race",
      idempotency_key: "table-race-409",
      status: "open",
      audit_timestamp: "2026-12-18T12:00:00.000Z",
    };

    let getCalls = 0;
    const racingClient: TableClientLike = {
      createTable: vi.fn(async () => {
        // Simulate 409 TableAlreadyExists on startup
        throw Object.assign(new Error("TableAlreadyExists"), {
          statusCode: 409,
          code: "TableAlreadyExists",
        });
      }),
      getEntity: vi.fn(async () => {
        getCalls += 1;
        // First get() returns 404 (simulating both replicas checking before either writes)
        if (getCalls === 1) {
          throw Object.assign(new Error("ResourceNotFound"), {
            statusCode: 404,
            code: "ResourceNotFound",
          });
        }
        // Second get() after 409 Conflict returns the winning entity from the other replica
        return {
          partitionKey: "escalation",
          rowKey: winningTicket.idempotency_key,
          ...winningTicket,
        };
      }) as unknown as TableClientLike["getEntity"],
      createEntity: vi.fn(async () => {
        throw Object.assign(new Error("EntityAlreadyExists"), {
          statusCode: 409,
          code: "EntityAlreadyExists",
        });
      }),
    };

    const store = new NovaDeskStore(new AzureTableIdempotencyStore({ tableClient: racingClient }));
    const input = CreateEscalationTicketInputSchema.parse({
      incident_id: "INC-1042",
      severity: "sev1",
      reason: "Concurrent replica race",
      idempotency_key: "table-race-409",
    });

    const result = await handleCreateEscalationTicket(store, input);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.data.idempotent_replay).toBe(true);
    expect(result.data.ticket).toEqual(winningTicket);
    expect(racingClient.createEntity).toHaveBeenCalledTimes(1);
    expect(racingClient.getEntity).toHaveBeenCalledTimes(2);
  });

  it("AzureTableIdempotencyStore returns IDEMPOTENCY_CONFLICT when 409 race winner has different parameters", async () => {
    const winningTicket: EscalationTicket = {
      ticket_id: "ESC-WINNER02",
      incident_id: "INC-1042",
      severity: "sev1",
      reason: "Original reason from replica A",
      idempotency_key: "table-race-mismatch",
      status: "open",
      audit_timestamp: "2026-12-18T12:05:00.000Z",
    };

    let getCalls = 0;
    const racingClient: TableClientLike = {
      createTable: vi.fn(async () => {}),
      getEntity: vi.fn(async () => {
        getCalls += 1;
        if (getCalls === 1) {
          throw Object.assign(new Error("ResourceNotFound"), { statusCode: 404 });
        }
        return {
          partitionKey: "escalation",
          rowKey: winningTicket.idempotency_key,
          ...winningTicket,
        };
      }) as unknown as TableClientLike["getEntity"],
      createEntity: vi.fn(async () => {
        throw Object.assign(new Error("EntityAlreadyExists"), { statusCode: 409 });
      }),
    };

    const store = new NovaDeskStore(new AzureTableIdempotencyStore({ tableClient: racingClient }));
    const conflictingInput = CreateEscalationTicketInputSchema.parse({
      incident_id: "INC-1042",
      severity: "sev2",
      reason: "Different payload from replica B",
      idempotency_key: "table-race-mismatch",
    });

    const result = await handleCreateEscalationTicket(store, conflictingInput);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("IDEMPOTENCY_CONFLICT");
    }
  });
});
