import "./instrument";

import { NestFactory } from "@nestjs/core";
import type { NestExpressApplication } from "@nestjs/platform-express";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";

import helmet from "helmet";
import { AppModule } from "./app.module";
import { RedisIoAdapter } from "./gateways/redis-io.adapter";
import { registerGlobalExceptionFilters } from "./common/global-exception-filters";
import { buildGlobalValidationPipe } from "./common/global-validation-pipe";
import { schemelessLinkBaseVars } from "./common/html-escape";
import { assertSecrets } from "./assert-secrets";
import { assertWebBaseUrlAtBoot } from "./config/web-base-url";

const DEFAULT_CORS_ORIGINS = [
  "http://localhost:3001", // web dashboard
  "http://localhost:8081", // Expo web
  "http://localhost:19000", // Expo DevTools
  "http://localhost:19006", // Expo web (legacy)
];

// In production set these env vars:
//   CORS_ORIGINS=https://app.routeflow.io,https://routeflow.up.railway.app
//   CORS_WILDCARD_DOMAINS=routeflow.io,routeflow.app
// Any subdomain of CORS_WILDCARD_DOMAINS is then allowed automatically.

function buildWildcardPatterns(): RegExp[] {
  const raw = process.env.CORS_WILDCARD_DOMAINS ?? "";
  return raw
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((domain) => {
      const escaped = domain.replace(/\./g, "\\.");
      return new RegExp(`^https?:\\/\\/[a-z0-9][a-z0-9-]*\\.${escaped}$`);
    });
}

async function bootstrap() {
  assertSecrets();
  // Production never defaults the public web origin to localhost (a payer was once sent there by Checkout); this throws
  // before anything listens and exports the resolved base into WEB_URL for every reader.
  assertWebBaseUrlAtBoot();
  // B809: every email link is built from these. Without a scheme, each link renders as plain
  // text (see safeLinkHref), so say so loudly at boot rather than per email.
  for (const name of schemelessLinkBaseVars()) {
    console.error(
      `\n⚠️  ${name} does not start with http:// or https:// — email links built from it render without a link\n`,
    );
  }
  const app = await NestFactory.create<NestExpressApplication>(AppModule, {
    // rawBody: true preserves req.rawBody for Stripe webhook signature verification
    rawBody: true,
  });

  // ─── Proxy trust ──────────────────────────────────────────────────────────────
  // Railway sits behind two proxy hops: Railway's own load balancer (hop 1)
  // and the Fastly CDN edge (hop 2). Without trusting both hops, Express uses
  // the rotating Fastly edge IP as req.ip, which makes per-IP rate limiting
  // useless (each request from the same client appears to come from a
  // different Fastly node and gets its own counter).
  // trust proxy = 2 skips both hops → req.ip = real client IP from XFF.
  app.getHttpAdapter().getInstance().set("trust proxy", 2);

  // ─── Security headers (helmet) ──────────────────────────────────────────────
  app.use(helmet());

  // ─── Body size limit ────────────────────────────────────────────────────────
  // 2mb covers all regular payloads. Bulk-import endpoints that need more
  // should stream uploads to object storage (R2/S3) directly.
  // MUST go through Nest's useBodyParser, never `app.use(json(...))`: a manual
  // express.json() consumes the stream ahead of Nest's parser, so the
  // `rawBody: true` capture above silently never happens and every Stripe
  // webhook (platform AND connect) fails signature verification with
  // req.rawBody undefined. Found live: all connect webhooks 503'd with
  // "rawBody=false" while the secret and key were fine.
  app.useBodyParser("json", { limit: "2mb" });

  // ─── WebSocket adapter (Redis pub/sub) ──────────────────────────────────────
  const ioAdapter = new RedisIoAdapter(app);
  await ioAdapter.connectToRedis();
  app.useWebSocketAdapter(ioAdapter);

  // ─── Global prefix ──────────────────────────────────────────────────────────
  app.setGlobalPrefix("api/v1");

  // ─── CORS ───────────────────────────────────────────────────────────────────
  const corsOrigins = process.env.CORS_ORIGINS
    ? process.env.CORS_ORIGINS.split(",").map((o) => o.trim())
    : DEFAULT_CORS_ORIGINS;

  const wildcardPatterns = buildWildcardPatterns();

  app.enableCors({
    origin: (origin, callback) => {
      // Allow server-to-server calls (no Origin) and same-origin requests
      if (!origin) return callback(null, true);
      // Exact allow-list (explicit origins + localhost defaults)
      if (corsOrigins.includes(origin)) return callback(null, true);
      // Any localhost port is allowed in development
      if (/^http:\/\/localhost:\d+$/.test(origin)) return callback(null, true);
      // Wildcard subdomain patterns — e.g. *.routeflow.io, *.routeflow.app
      if (wildcardPatterns.some((p) => p.test(origin))) return callback(null, true);
      callback(new Error(`CORS: origin '${origin}' not allowed`));
    },
    credentials: true,
  });

  // ─── Global exception filters ────────────────────────────────────────────────
  // Sentry catch-all, the SA-767 stock-lock backstop (55P03/40P01/40001/P2028/P2034 -> 503), the
  // 429 Retry-After filter and the multer 400 filter. ORDER IS LOAD-BEARING and lives (documented and
  // pinned) in common/global-exception-filters.ts, not here.
  registerGlobalExceptionFilters(app);

  // ─── Validation ─────────────────────────────────────────────────────────────
  // The coded constraints (e.g. a reserved stock reference -> 400 STOCK_REFERENCE_RESERVED) live in the builder.
  app.useGlobalPipes(buildGlobalValidationPipe());

  // ─── Swagger (dev / staging only) ───────────────────────────────────────────
  if (process.env.NODE_ENV !== "production") {
    const config = new DocumentBuilder()
      .setTitle("RouteFlow API")
      .setDescription("REST API for the RouteFlow delivery management platform")
      .setVersion("1.0")
      .addBearerAuth()
      .build();
    const document = SwaggerModule.createDocument(app, config);
    SwaggerModule.setup("api/docs", app, document);

    // Redirect bare root to Swagger UI
    const expressApp = app.getHttpAdapter().getInstance();
    expressApp.get("/", (_req: any, res: any) => res.redirect("/api/docs"));
  }

  // ─── Graceful shutdown ──────────────────────────────────────────────────────
  app.enableShutdownHooks();

  const port = process.env.PORT ?? 3000;
  await app.listen(port);
  console.log(`🚀 RouteFlow API listening on http://localhost:${port}/api/v1`);
  if (process.env.NODE_ENV !== "production") {
    console.log(`📄 Swagger UI at http://localhost:${port}/api/docs`);
  }
}
bootstrap();
