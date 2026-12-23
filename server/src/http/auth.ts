import { createHash, timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AuthLogMeta } from "./entraAuth.js";

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Optional Bearer token guard controlled by MCP_API_KEY.
 * - Unset/empty: bypassed for frictionless local development.
 * - Set: enforces constant-time Bearer token verification and returns 401 on failure.
 */
export function createBearerAuthMiddleware(apiKey?: string) {
  const trimmedKey = apiKey?.trim();
  const expectedDigest = trimmedKey ? sha256(trimmedKey) : null;

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!expectedDigest) {
      res.locals.authLogMeta = {
        auth_mode: "none",
        auth_ok: true,
        verified_role: null,
        has_oid: false,
      } satisfies AuthLogMeta;
      next();
      return;
    }

    const authHeader = req.header("authorization");
    const match = authHeader?.match(/^Bearer\s+(.+)$/i);
    const providedToken = match?.[1]?.trim();

    if (!providedToken || !timingSafeEqual(sha256(providedToken), expectedDigest)) {
      res.locals.authLogMeta = {
        auth_mode: "apikey",
        auth_ok: false,
        verified_role: null,
        has_oid: false,
      } satisfies AuthLogMeta;
      res.setHeader("WWW-Authenticate", 'Bearer realm="novadesk-cloudops-mcp"');
      res.status(401).json({
        error: "unauthorized",
        message: "Valid Bearer token required.",
      });
      return;
    }

    res.locals.authLogMeta = {
      auth_mode: "apikey",
      auth_ok: true,
      verified_role: null,
      has_oid: false,
    } satisfies AuthLogMeta;
    next();
  };
}
