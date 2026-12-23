import type { NextFunction, Request, Response } from "express";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isLoopbackOrigin(origin: string): boolean {
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

function normalizeOrigin(origin: string): string | null {
  try {
    return new URL(origin).origin.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Validates the HTTP `Origin` header on `/mcp` requests per the MCP Streamable HTTP spec
 * to mitigate DNS-rebinding attacks from untrusted browser contexts.
 *
 * - Non-browser MCP clients that omit `Origin` are permitted.
 * - Loopback origins (e.g., local MCP Inspector) are permitted by default.
 * - Additional trusted browser origins can be configured via `MCP_ALLOWED_ORIGINS`.
 */
export function createOriginValidationMiddleware(allowedOrigins: readonly string[] = []) {
  const normalizedAllowlist = new Set<string>();
  for (const entry of allowedOrigins) {
    const normalized = normalizeOrigin(entry.trim());
    if (normalized) {
      normalizedAllowlist.add(normalized);
    }
  }

  return (req: Request, res: Response, next: NextFunction): void => {
    const origin = req.header("origin");
    if (!origin) {
      next();
      return;
    }

    const normalized = normalizeOrigin(origin);
    if (normalized && (isLoopbackOrigin(origin) || normalizedAllowlist.has(normalized))) {
      next();
      return;
    }

    res.status(403).json({
      error: "forbidden_origin",
      message: "Origin not allowed for Streamable HTTP MCP endpoint.",
    });
  };
}
