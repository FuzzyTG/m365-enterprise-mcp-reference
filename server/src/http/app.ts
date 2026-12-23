import express, {
  type Express,
  type NextFunction,
  type Request,
  type RequestHandler,
  type Response,
} from "express";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { IdempotencyStore } from "../data/idempotency.js";
import { NovaDeskStore } from "../data/store.js";
import { createMcpServer, SERVER_NAME, SERVER_VERSION } from "../mcp/server.js";
import { createBearerAuthMiddleware } from "./auth.js";
import {
  buildProtectedResourceMetadata,
  createEntraAuthMiddleware,
  validateEntraConfig,
  type EntraAuthConfig,
  type VerifiedCallerContext,
} from "./entraAuth.js";
import { createHttpLoggingMiddleware, type LogSink } from "./logging.js";
import { createOriginValidationMiddleware } from "./origin.js";

export type AuthMode = "apikey" | "entra";

export interface AppOptions {
  authMode?: AuthMode;
  apiKey?: string;
  entra?: EntraAuthConfig;
  allowedOrigins?: readonly string[];
  store?: NovaDeskStore;
  idempotencyStore?: IdempotencyStore;
  logger?: LogSink;
}

export function createApp(options: AppOptions = {}): Express {
  const store = options.store ?? new NovaDeskStore(options.idempotencyStore);
  const authMode: AuthMode = options.authMode ?? "apikey";
  const apiKey = options.apiKey?.trim() || undefined;

  let authMiddleware: RequestHandler;
  let effectiveAuthMode: "entra" | "apikey" | "none";
  let protectedResourceMetadata: ReturnType<typeof buildProtectedResourceMetadata> | null = null;

  if (authMode === "entra") {
    if (!options.entra) {
      throw new Error("Entra auth configuration is required when authMode is 'entra'.");
    }
    const validatedEntra = validateEntraConfig(options.entra);
    protectedResourceMetadata = buildProtectedResourceMetadata(validatedEntra);
    authMiddleware = createEntraAuthMiddleware(validatedEntra);
    effectiveAuthMode = "entra";
  } else {
    authMiddleware = createBearerAuthMiddleware(apiKey);
    effectiveAuthMode = apiKey ? "apikey" : "none";
  }

  const originGuard = createOriginValidationMiddleware(options.allowedOrigins);
  const requestLogger = createHttpLoggingMiddleware(options.logger);

  const app = express();
  app.disable("x-powered-by");
  app.use(requestLogger);
  app.use(express.json({ limit: "1mb" }));

  // Return a JSON-RPC Parse Error (-32700) on malformed JSON bodies.
  app.use((err: unknown, _req: Request, res: Response, next: NextFunction) => {
    if (err instanceof SyntaxError && "status" in err && (err as { status?: number }).status === 400) {
      res.status(400).json({
        jsonrpc: "2.0",
        error: {
          code: -32700,
          message: "Parse error: invalid JSON body",
        },
        id: null,
      });
      return;
    }
    next(err);
  });

  app.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).json({
      status: "ok",
      service: SERVER_NAME,
      version: SERVER_VERSION,
      transport: "streamable-http",
      mode: "stateless",
      auth_enabled: effectiveAuthMode !== "none",
      auth_mode: effectiveAuthMode,
      idempotency_backend: store.idempotencyBackend,
      timestamp: new Date().toISOString(),
    });
  });

  if (protectedResourceMetadata) {
    const metadata = protectedResourceMetadata;
    app.get("/.well-known/oauth-protected-resource", (_req: Request, res: Response) => {
      res.setHeader("Cache-Control", "public, max-age=300");
      res.status(200).json(metadata);
    });
  }

  app.post("/mcp", originGuard, authMiddleware, async (req: Request, res: Response) => {
    const callerContext = res.locals.callerContext as VerifiedCallerContext | undefined;
    const mcpServer = createMcpServer(store, callerContext);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error("[novadesk-mcp] Failed to handle /mcp request:", error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  const methodNotAllowed = (_req: Request, res: Response): void => {
    res.setHeader("Allow", "POST");
    res.status(405).json({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed in stateless Streamable HTTP mode. Use POST /mcp.",
      },
      id: null,
    });
  };

  app.get("/mcp", originGuard, authMiddleware, methodNotAllowed);
  app.delete("/mcp", originGuard, authMiddleware, methodNotAllowed);

  return app;
}
