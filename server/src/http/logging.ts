import type { NextFunction, Request, Response } from "express";
import type { CallerRole } from "../data/store.js";
import type { AuthLogMeta } from "./entraAuth.js";

export type LogSink = (line: string) => void;

const MAX_CAPTURE_BYTES = 512;
const MAX_ERROR_PREVIEW_CHARS = 300;

export interface HttpRequestLogEntry {
  event: "http_request";
  timestamp: string;
  method: string;
  path: string;
  status: number;
  duration_ms: number;
  content_type: string | null;
  accept: string | null;
  origin: string | null;
  mcp_protocol_version: string | null;
  mcp_session_id: string | null;
  user_agent: string | null;
  has_auth_header: boolean;
  auth_mode?: "entra" | "apikey" | "none";
  auth_ok?: boolean;
  verified_role?: CallerRole | null;
  has_oid?: boolean;
  rpc_method: string | null;
  rpc_id: string | number | null;
  aborted?: boolean;
  error_preview?: string;
}

function toBuffer(chunk: unknown, encoding?: BufferEncoding): Buffer | null {
  if (chunk === null || chunk === undefined) {
    return null;
  }
  if (Buffer.isBuffer(chunk)) {
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (typeof chunk === "string") {
    return Buffer.from(chunk, encoding ?? "utf8");
  }
  return null;
}

function extractRpcMeta(body: unknown): {
  rpc_method: string | null;
  rpc_id: string | number | null;
} {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { rpc_method: null, rpc_id: null };
  }
  const record = body as Record<string, unknown>;
  const rpc_method = typeof record.method === "string" ? record.method : null;
  const rpc_id =
    typeof record.id === "string" || typeof record.id === "number" ? record.id : null;
  return { rpc_method, rpc_id };
}

/**
 * Safe structured JSON HTTP diagnostic logger.
 * - Never logs the Authorization header value, API keys, or secrets (only `has_auth_header: boolean`).
 * - Captures up to 300 chars of response body as `error_preview` for 4xx/5xx responses, including
 *   responses written directly to Node's ServerResponse by StreamableHTTPServerTransport.
 */
export function createHttpLoggingMiddleware(logSink: LogSink = (line) => console.log(line)) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const startNs = process.hrtime.bigint();
    const chunks: Buffer[] = [];
    let capturedBytes = 0;

    const captureChunk = (chunk: unknown, encoding?: BufferEncoding): void => {
      if (capturedBytes >= MAX_CAPTURE_BYTES) {
        return;
      }
      const buf = toBuffer(chunk, encoding);
      if (!buf || buf.length === 0) {
        return;
      }
      const remaining = MAX_CAPTURE_BYTES - capturedBytes;
      const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
      chunks.push(slice);
      capturedBytes += slice.length;
    };

    const originalWrite = res.write;
    const originalEnd = res.end;

    res.write = ((...args: Parameters<typeof res.write>): boolean => {
      const [chunk, encodingOrCb] = args;
      const encoding = typeof encodingOrCb === "string" ? encodingOrCb : undefined;
      captureChunk(chunk, encoding);
      return Reflect.apply(originalWrite, res, args) as boolean;
    }) as typeof res.write;

    res.end = ((...args: Parameters<typeof res.end>): Response => {
      const [chunkOrCb, encodingOrCb] = args;
      if (typeof chunkOrCb !== "function") {
        const encoding = typeof encodingOrCb === "string" ? encodingOrCb : undefined;
        captureChunk(chunkOrCb, encoding);
      }
      return Reflect.apply(originalEnd, res, args) as Response;
    }) as typeof res.end;

    let logged = false;
    const emitLog = (aborted: boolean): void => {
      if (logged) {
        return;
      }
      logged = true;

      const durationMs = Math.round((Number(process.hrtime.bigint() - startNs) / 1e6) * 100) / 100;
      const { rpc_method, rpc_id } = extractRpcMeta(req.body);
      const status = res.statusCode;

      const authMeta = res.locals.authLogMeta as AuthLogMeta | undefined;

      const entry: HttpRequestLogEntry = {
        event: "http_request",
        timestamp: new Date().toISOString(),
        method: req.method,
        path: req.path,
        status,
        duration_ms: durationMs,
        content_type: req.header("content-type") ?? null,
        accept: req.header("accept") ?? null,
        origin: req.header("origin") ?? null,
        mcp_protocol_version: req.header("mcp-protocol-version") ?? null,
        mcp_session_id: req.header("mcp-session-id") ?? null,
        user_agent: req.header("user-agent") ?? null,
        has_auth_header: Boolean(req.header("authorization")),
        rpc_method,
        rpc_id,
      };

      if (authMeta) {
        entry.auth_mode = authMeta.auth_mode;
        entry.auth_ok = authMeta.auth_ok;
        entry.verified_role = authMeta.verified_role;
        entry.has_oid = authMeta.has_oid;
      }

      if (aborted) {
        entry.aborted = true;
      }

      if (status >= 400 && chunks.length > 0) {
        const preview = Buffer.concat(chunks).toString("utf8").trim();
        if (preview.length > 0) {
          entry.error_preview = preview.slice(0, MAX_ERROR_PREVIEW_CHARS);
        }
      }

      logSink(JSON.stringify(entry));
    };

    res.on("finish", () => emitLog(false));
    res.on("close", () => emitLog(!res.writableEnded));

    next();
  };
}
