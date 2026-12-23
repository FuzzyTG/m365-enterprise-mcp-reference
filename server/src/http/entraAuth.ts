import type { NextFunction, Request, Response } from "express";
import {
  createRemoteJWKSet,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";
import type { CallerRole } from "../data/store.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const ENTRA_ROLE_ONCALL = "NovaDesk.OnCall";
export const ENTRA_ROLE_VIEWER = "NovaDesk.Viewer";
export const AUTHORIZED_ENTRA_ROLES = new Set<string>([ENTRA_ROLE_ONCALL, ENTRA_ROLE_VIEWER]);

export interface EntraAuthConfig {
  readonly tenantId: string;
  readonly apiClientId: string;
  readonly publicBaseUrl: string;
  readonly requiredScope?: string;
  /** Optional custom JWKS resolver or public key for deterministic unit testing. */
  readonly jwks?: JWTVerifyGetKey | CryptoKey;
}

export interface VerifiedCallerContext {
  readonly auth_source: "entra_jwt";
  readonly caller_oid: string;
  readonly caller_upn: string;
  readonly verified_role: CallerRole;
  readonly scopes: readonly string[];
  readonly roles: readonly string[];
}

export interface AuthLogMeta {
  readonly auth_mode: "entra" | "apikey" | "none";
  readonly auth_ok: boolean;
  readonly verified_role: CallerRole | null;
  readonly has_oid: boolean;
}

export interface ProtectedResourceMetadata {
  readonly resource: string;
  readonly authorization_servers: readonly string[];
  readonly scopes_supported: readonly string[];
  readonly bearer_methods_supported: readonly string[];
}

export interface ValidatedEntraConfig {
  readonly tenantId: string;
  readonly apiClientId: string;
  readonly publicBaseUrl: string;
  readonly requiredScope: string;
  readonly jwks?: JWTVerifyGetKey | CryptoKey;
}

export function validateEntraConfig(config: EntraAuthConfig): ValidatedEntraConfig {
  const tenantId = config.tenantId?.trim();
  if (!tenantId || !UUID_REGEX.test(tenantId)) {
    throw new Error(
      `Invalid ENTRA_TENANT_ID: "${config.tenantId ?? ""}". Expected a valid Entra tenant UUID.`
    );
  }

  const apiClientId = config.apiClientId?.trim();
  if (!apiClientId || !UUID_REGEX.test(apiClientId)) {
    throw new Error(
      `Invalid ENTRA_API_CLIENT_ID: "${config.apiClientId ?? ""}". Expected a valid Entra application (client) UUID.`
    );
  }

  const rawBaseUrl = config.publicBaseUrl?.trim();
  if (!rawBaseUrl) {
    throw new Error("PUBLIC_BASE_URL is required when AUTH_MODE=entra.");
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawBaseUrl);
  } catch {
    throw new Error(
      `Invalid PUBLIC_BASE_URL: "${rawBaseUrl}". Expected an absolute http:// or https:// URL.`
    );
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error(
      `Invalid PUBLIC_BASE_URL protocol: "${parsedUrl.protocol}". Expected http: or https:.`
    );
  }
  const publicBaseUrl = rawBaseUrl.replace(/\/+$/, "");

  const requiredScope = config.requiredScope?.trim() || "mcp.access";

  return {
    tenantId,
    apiClientId,
    publicBaseUrl,
    requiredScope,
    jwks: config.jwks,
  };
}

export function buildProtectedResourceMetadata(
  config: ValidatedEntraConfig
): ProtectedResourceMetadata {
  return {
    resource: `${config.publicBaseUrl}/mcp`,
    authorization_servers: [`https://login.microsoftonline.com/${config.tenantId}/v2.0`],
    scopes_supported: [`api://${config.apiClientId}/${config.requiredScope}`],
    bearer_methods_supported: ["header"],
  };
}

export function buildEntraWwwAuthenticateHeader(config: ValidatedEntraConfig): string {
  const resourceMetadataUrl = `${config.publicBaseUrl}/.well-known/oauth-protected-resource`;
  const scope = `api://${config.apiClientId}/${config.requiredScope}`;
  return `Bearer resource_metadata="${resourceMetadataUrl}", scope="${scope}"`;
}

function extractScopes(payload: JWTPayload): string[] {
  const rawScp = payload.scp;
  if (typeof rawScp !== "string" || rawScp.trim().length === 0) {
    return [];
  }
  return rawScp
    .trim()
    .split(/\s+/)
    .filter((s) => s.length > 0);
}

function extractRoles(payload: JWTPayload): string[] {
  const rawRoles = payload.roles;
  if (!Array.isArray(rawRoles)) {
    return [];
  }
  return rawRoles.filter((r): r is string => typeof r === "string" && r.trim().length > 0);
}

export function deriveCallerContextFromPayload(
  payload: JWTPayload,
  requiredScope: string
): VerifiedCallerContext | null {
  const scopes = extractScopes(payload);
  const roles = extractRoles(payload);

  const hasRequiredScope = scopes.includes(requiredScope);

  if (!hasRequiredScope) {
    return null;
  }

  const rawOid = typeof payload.oid === "string" ? payload.oid.trim() : "";
  const rawSub = typeof payload.sub === "string" ? payload.sub.trim() : "";
  const caller_oid = rawOid || rawSub || "unknown";

  const rawPreferred =
    typeof payload.preferred_username === "string" ? payload.preferred_username.trim() : "";
  const rawUpn = typeof payload.upn === "string" ? payload.upn.trim() : "";
  const caller_upn = rawPreferred || rawUpn || "unknown";

  let verified_role: CallerRole = "viewer";
  if (roles.includes(ENTRA_ROLE_ONCALL)) {
    verified_role = "oncall_engineer";
  } else if (roles.includes(ENTRA_ROLE_VIEWER)) {
    verified_role = "viewer";
  }

  return {
    auth_source: "entra_jwt",
    caller_oid,
    caller_upn,
    verified_role,
    scopes,
    roles,
  };
}

export function createEntraAuthMiddleware(rawConfig: EntraAuthConfig) {
  const config = validateEntraConfig(rawConfig);
  const jwks =
    config.jwks ??
    createRemoteJWKSet(
      new URL(`https://login.microsoftonline.com/${config.tenantId}/discovery/v2.0/keys`)
    );

  const allowedIssuers = [
    `https://login.microsoftonline.com/${config.tenantId}/v2.0`,
    `https://sts.windows.net/${config.tenantId}/`,
  ];
  const allowedAudiences = [config.apiClientId, `api://${config.apiClientId}`];
  const wwwAuthenticate = buildEntraWwwAuthenticateHeader(config);

  const rejectUnauthorized = (res: Response): void => {
    res.locals.authLogMeta = {
      auth_mode: "entra",
      auth_ok: false,
      verified_role: null,
      has_oid: false,
    } satisfies AuthLogMeta;
    res.setHeader("WWW-Authenticate", wwwAuthenticate);
    res.status(401).json({
      error: "unauthorized",
      message: "Valid Entra ID Bearer token required.",
    });
  };

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.header("authorization");
    const match = authHeader?.match(/^Bearer\s+(.+)$/i);
    const token = match?.[1]?.trim();

    if (!token) {
      rejectUnauthorized(res);
      return;
    }

    try {
      const verifyOptions = {
        issuer: allowedIssuers,
        audience: allowedAudiences,
        algorithms: ["RS256"],
      };
      const { payload } =
        typeof jwks === "function"
          ? await jwtVerify(token, jwks, verifyOptions)
          : await jwtVerify(token, jwks, verifyOptions);

      const callerContext = deriveCallerContextFromPayload(payload, config.requiredScope);
      if (!callerContext) {
        rejectUnauthorized(res);
        return;
      }

      res.locals.callerContext = callerContext;
      res.locals.authLogMeta = {
        auth_mode: "entra",
        auth_ok: true,
        verified_role: callerContext.verified_role,
        has_oid: callerContext.caller_oid !== "unknown",
      } satisfies AuthLogMeta;

      next();
    } catch {
      rejectUnauthorized(res);
    }
  };
}
