import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PostgresTenantAdministration, PostgresVectorMemoryRanker, PostgresOperations, grantPostgresRuntimePrivileges } from "@_89/fold-postgres";

import { CompositeAuthenticator, PostgresMembershipResolver, StaticIdentityDirectory } from "./auth.js";
import {
  ClerkAuthenticator,
  ClerkBackendTokenVerifier,
  ClerkProvisioningWebhook,
  parseClerkBindingConfiguration,
} from "./clerk.js";
import { JournalSdkRegistry, PostgresSdkRegistry } from "./registry.js";
import { FixedWindowRateLimiter } from "./rate-limit.js";
import { LocalLexicalMemoryRanker } from "./recall.js";
import {
  ClaudeReasoner,
  CodexReasoner,
  GeminiReasoner,
  HttpModelReasoner,
  LocalEvidenceReasoner,
  ReasoningProviderCatalog,
  type ReasoningProvider,
  type ReasoningProviderDescriptor,
} from "./reasoning.js";
import { createApiServer } from "./server.js";
import { HttpMemoryEmbeddingProvider } from "./embeddings.js";
import { installApiLaunchAgent } from "./install.js";
import { homedir } from "node:os";
import { loadEnvironmentSecretFiles, postgresStartupPolicy } from "./environment.js";
import { ApiOperations, BoundedDependencyProbe } from "./operations.js";
import { retryTransientStartup, truncateOversizedLog } from "./startup-retry.js";

function portFromEnvironment(value: string | undefined): number {
  const port = value === undefined ? 3000 : Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new TypeError("FOLD_API_PORT must be an integer within [1, 65535]");
  }
  return port;
}

function nonNegativeIntegerFromEnvironment(
  name: string,
  value: string | undefined,
  fallback: number,
): number {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
  return parsed;
}

function corsOriginsFromEnvironment(value: string | undefined): readonly string[] | undefined {
  if (value === undefined || value.trim().length === 0) return undefined;
  const origins = value.split(",").map((origin) => origin.trim());
  if (origins.some((origin) => origin.length === 0)) {
    throw new TypeError("FOLD_API_CORS_ORIGINS must be a comma-separated list of origins");
  }
  return origins;
}

function booleanFromEnvironment(name: string, value: string | undefined): boolean {
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new TypeError(`${name} must be true or false`);
}

function requiredEnvironment(name: string, value: string | undefined): string {
  if (value === undefined || value.trim().length === 0) throw new TypeError(`${name} is required`);
  return value;
}

function commaSeparatedEnvironment(name: string, value: string | undefined): readonly string[] {
  const entries = requiredEnvironment(name, value).split(",").map((entry) => entry.trim());
  if (entries.some((entry) => entry.length === 0)) {
    throw new TypeError(`${name} must be a comma-separated list without empty entries`);
  }
  const origins = entries.map((entry) => {
    let url: URL;
    try {
      url = new URL(entry);
    } catch {
      throw new TypeError(`${name} entries must be absolute HTTP(S) origins`);
    }
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.origin !== entry) {
      throw new TypeError(`${name} entries must be absolute HTTP(S) origins`);
    }
    return url.origin;
  });
  return [...new Set(origins)];
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((argument) => argument !== "--");
  const command = args[0] ?? "serve";
  if (command === "install-service") {
    process.stdout.write(`${await installApiLaunchAgent(fileURLToPath(import.meta.url))}\n`);
    return;
  }
  if (command !== "serve" && command !== "migrate" && command !== "bootstrap") throw new TypeError("supported commands: serve, migrate, bootstrap, install-service");
  await loadEnvironmentSecretFiles(process.env);
  const startup = postgresStartupPolicy(command, process.env);
  const credentials = process.env.FOLD_API_CREDENTIALS_JSON;
  const directory = credentials === undefined || credentials.trim().length === 0
    ? undefined
    : StaticIdentityDirectory.fromJson(credentials);
  const clerkEnabled = [
    process.env.CLERK_SECRET_KEY,
    process.env.CLERK_PUBLISHABLE_KEY,
    process.env.CLERK_MACHINE_SECRET_KEY,
    process.env.FOLD_CLERK_AUTHORIZED_PARTIES,
    process.env.FOLD_CLERK_BINDINGS_JSON,
    process.env.CLERK_WEBHOOK_SIGNING_SECRET,
  ].some((value) => value !== undefined);
  if (directory === undefined && !clerkEnabled && command !== "migrate") {
    throw new TypeError("FOLD_API_CREDENTIALS_JSON or CLERK_SECRET_KEY is required");
  }
  const dataDirectory = process.env.FOLD_DATA_DIR ?? join(process.cwd(), ".data", "fold");
  const databaseUrl = process.env.FOLD_DATABASE_URL;
  const schema = process.env.FOLD_POSTGRES_SCHEMA ?? "public";
  if (command !== "serve" && !databaseUrl?.trim()) throw new TypeError("Migration/bootstrap requires FOLD_DATABASE_URL");
  if (clerkEnabled && (databaseUrl === undefined || databaseUrl.trim().length === 0)) {
    throw new TypeError("Clerk authentication requires FOLD_DATABASE_URL");
  }
  const requireRlsEnforcement = booleanFromEnvironment(
    "FOLD_REQUIRE_TENANT_RLS",
    process.env.FOLD_REQUIRE_TENANT_RLS,
  );
  const registry = databaseUrl === undefined || databaseUrl.trim().length === 0
    ? new JournalSdkRegistry(dataDirectory)
    : new PostgresSdkRegistry({ connectionString: databaseUrl, schema, schemaMode: startup.schemaMode, requireRlsEnforcement });
  const tenantAdministration = databaseUrl === undefined || databaseUrl.trim().length === 0
    ? undefined
    : new PostgresTenantAdministration({ connectionString: databaseUrl, schema, schemaMode: startup.schemaMode, requireRlsEnforcement });
  let clerkConfiguration: ReturnType<typeof parseClerkBindingConfiguration> | undefined;
  let clerkAuthenticator: ClerkAuthenticator | undefined;
  let clerkProvisioningWebhook: ClerkProvisioningWebhook | undefined;
  if (clerkEnabled) {
    if (tenantAdministration === undefined) throw new TypeError("Clerk tenant administration is unavailable");
    const webhookSigningSecret = process.env.CLERK_WEBHOOK_SIGNING_SECRET;
    const bindingConfiguration = process.env.FOLD_CLERK_BINDINGS_JSON;
    if (webhookSigningSecret !== undefined && bindingConfiguration !== undefined) {
      throw new TypeError("CLERK_WEBHOOK_SIGNING_SECRET and FOLD_CLERK_BINDINGS_JSON are mutually exclusive");
    }
    if (webhookSigningSecret === undefined) {
      clerkConfiguration = parseClerkBindingConfiguration(requiredEnvironment(
        "FOLD_CLERK_BINDINGS_JSON",
        bindingConfiguration,
      ));
    } else {
      clerkProvisioningWebhook = new ClerkProvisioningWebhook(tenantAdministration, {
        signingSecret: requiredEnvironment("CLERK_WEBHOOK_SIGNING_SECRET", webhookSigningSecret),
        ...(process.env.FOLD_CLERK_DEFAULT_WORKSPACE === undefined
          ? {}
          : { defaultWorkspaceId: requiredEnvironment("FOLD_CLERK_DEFAULT_WORKSPACE", process.env.FOLD_CLERK_DEFAULT_WORKSPACE) }),
      });
    }
    clerkAuthenticator = new ClerkAuthenticator(
      new ClerkBackendTokenVerifier({
        secretKey: requiredEnvironment("CLERK_SECRET_KEY", process.env.CLERK_SECRET_KEY),
        publishableKey: requiredEnvironment("CLERK_PUBLISHABLE_KEY", process.env.CLERK_PUBLISHABLE_KEY),
        authorizedParties: commaSeparatedEnvironment(
          "FOLD_CLERK_AUTHORIZED_PARTIES",
          process.env.FOLD_CLERK_AUTHORIZED_PARTIES,
        ),
        ...(process.env.CLERK_MACHINE_SECRET_KEY === undefined
          ? {}
          : {
              machineSecretKey: requiredEnvironment(
                "CLERK_MACHINE_SECRET_KEY",
                process.env.CLERK_MACHINE_SECRET_KEY,
              ),
            }),
      }),
      tenantAdministration,
    );
  }
  const authenticators = [directory, clerkAuthenticator].filter(
    (provider): provider is NonNullable<typeof provider> => provider !== undefined,
  );
  const authenticator = authenticators.length === 0 && command === "migrate"
    ? { authenticate: async () => undefined }
    : authenticators.length === 1
    ? authenticators[0]!
    : new CompositeAuthenticator(authenticators);
  const embeddingUrl = process.env.FOLD_EMBEDDING_URL;
  let vectorRanker: PostgresVectorMemoryRanker | undefined;
  if (embeddingUrl !== undefined) {
    if (databaseUrl === undefined || databaseUrl.trim().length === 0) {
      throw new TypeError("FOLD_EMBEDDING_URL requires FOLD_DATABASE_URL");
    }
    const model = process.env.FOLD_EMBEDDING_MODEL;
    const dimensions = Number(process.env.FOLD_EMBEDDING_DIMENSIONS);
    if (model === undefined) throw new TypeError("FOLD_EMBEDDING_MODEL is required when embeddings are enabled");
    vectorRanker = new PostgresVectorMemoryRanker({
      connectionString: databaseUrl,
      schema, schemaMode: startup.schemaMode,
      provider: new HttpMemoryEmbeddingProvider({
        url: embeddingUrl,
        model,
        dimensions,
        ...(process.env.FOLD_EMBEDDING_TOKEN === undefined ? {} : { token: process.env.FOLD_EMBEDDING_TOKEN }),
      }),
      requireRlsEnforcement,
    });
  }
  const host = process.env.FOLD_API_HOST ?? "127.0.0.1";
  const port = portFromEnvironment(process.env.FOLD_API_PORT);
  const rateLimit = nonNegativeIntegerFromEnvironment(
    "FOLD_API_RATE_LIMIT_PER_MINUTE",
    process.env.FOLD_API_RATE_LIMIT_PER_MINUTE,
    300,
  );
  const fleetOrphanAfterMs = nonNegativeIntegerFromEnvironment(
    "FOLD_FLEET_ORPHAN_AFTER_MS",
    process.env.FOLD_FLEET_ORPHAN_AFTER_MS,
    24 * 60 * 60_000,
  );
  if (fleetOrphanAfterMs === 0) throw new TypeError("FOLD_FLEET_ORPHAN_AFTER_MS must be greater than zero");
  const corsOrigins = corsOriginsFromEnvironment(process.env.FOLD_API_CORS_ORIGINS);
  const reasoningTimeoutMs = nonNegativeIntegerFromEnvironment(
    "FOLD_REASONING_TIMEOUT_MS",
    process.env.FOLD_REASONING_TIMEOUT_MS,
    60_000,
  );
  const geminiModel = process.env.FOLD_GEMINI_MODEL ?? "gemini-flash-latest";
  const claudeModel = process.env.FOLD_CLAUDE_MODEL ?? "claude-sonnet-5";
  const codexModel = process.env.FOLD_CODEX_MODEL ?? "gpt-5.3-codex";
  const knownProviders: ReasoningProviderDescriptor[] = [
    { id: `gemini:${geminiModel}`, kind: "model", provider: "gemini", model: geminiModel },
    { id: `claude:${claudeModel}`, kind: "model", provider: "claude", model: claudeModel },
    { id: `codex:${codexModel}`, kind: "model", provider: "codex", model: codexModel },
  ];
  const configuredProviders: ReasoningProvider[] = [];
  const geminiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  if (geminiKey !== undefined && geminiKey.trim()) configuredProviders.push(new GeminiReasoner({ apiKey: geminiKey, model: geminiModel, timeoutMs: reasoningTimeoutMs }));
  if (process.env.ANTHROPIC_API_KEY?.trim()) configuredProviders.push(new ClaudeReasoner({ apiKey: process.env.ANTHROPIC_API_KEY, model: claudeModel, timeoutMs: reasoningTimeoutMs }));
  if (process.env.OPENAI_API_KEY?.trim()) configuredProviders.push(new CodexReasoner({ apiKey: process.env.OPENAI_API_KEY, model: codexModel, timeoutMs: reasoningTimeoutMs }));
  const reasoningUrl = process.env.FOLD_REASONING_URL;
  if (reasoningUrl !== undefined) {
    const custom = new HttpModelReasoner({
      url: reasoningUrl,
      model: requiredEnvironment("FOLD_REASONING_MODEL", process.env.FOLD_REASONING_MODEL),
      ...(process.env.FOLD_REASONING_TOKEN === undefined ? {} : { token: process.env.FOLD_REASONING_TOKEN }),
      timeoutMs: reasoningTimeoutMs,
      maxEvidence: nonNegativeIntegerFromEnvironment("FOLD_REASONING_MAX_EVIDENCE", process.env.FOLD_REASONING_MAX_EVIDENCE, 10),
      maxInputCharacters: nonNegativeIntegerFromEnvironment("FOLD_REASONING_MAX_INPUT_CHARACTERS", process.env.FOLD_REASONING_MAX_INPUT_CHARACTERS, 50_000),
    });
    configuredProviders.push(custom);
    knownProviders.push(custom.descriptor);
  }
  const localReasoner = new LocalEvidenceReasoner();
  configuredProviders.push(localReasoner);
  knownProviders.push(localReasoner.descriptor);
  const reasoners = new ReasoningProviderCatalog({
    providers: configuredProviders,
    known: knownProviders,
    defaultProvider: process.env.FOLD_REASONING_DEFAULT_PROVIDER ?? (geminiKey?.trim() ? "gemini" : "local"),
  });
  const postgresOperations = databaseUrl?.trim() ? new PostgresOperations({ connectionString: databaseUrl, schema,
    embeddings: vectorRanker !== undefined, verifyRuntimeRole: startup.schemaMode === "verify" }) : undefined;
  const operations = new ApiOperations({ canonicalStore: new BoundedDependencyProbe(async (signal) => {
    if (postgresOperations !== undefined) await postgresOperations.probe(signal);
    else { signal.throwIfAborted(); await registry.open(); }
  }, 3_000, 2_000) }, { captureWorker: undefined, memoryWorker: undefined, recentBackup: undefined },
    postgresOperations === undefined ? undefined : (tenant) => postgresOperations.consumerLag(tenant));
  let server: ReturnType<typeof createApiServer>;
  const startupShutdown = new AbortController();
  const abortStartup = () => startupShutdown.abort();
  if (command === "serve") {
    await truncateOversizedLog(join(homedir(), ".local", "state", "super-brain", "api", "service.error.log"));
    process.once("SIGINT", abortStartup);
    process.once("SIGTERM", abortStartup);
  }
  try {
    const openDependencies = async () => {
      await Promise.all([registry.open(), tenantAdministration?.open(), vectorRanker?.open()]);
      if (tenantAdministration !== undefined && startup.seedMemberships) {
        await tenantAdministration.replaceStaticMemberships(directory?.configuredMemberships() ?? []);
        if (clerkConfiguration !== undefined) {
          await tenantAdministration.replaceExternalIdentityBindings(
            "clerk",
            clerkConfiguration.organizations,
            clerkConfiguration.principals,
          );
          await tenantAdministration.replaceProviderMemberships("clerk", clerkConfiguration.memberships);
        }
      }
    };
    if (command === "serve") {
      const opened = await retryTransientStartup(async () => {
        await openDependencies();
        return true;
      }, { signal: startupShutdown.signal });
      if (opened === undefined) {
        operations.close();
        await Promise.all([registry.close(), vectorRanker?.close(), tenantAdministration?.close(), postgresOperations?.close()]);
        return;
      }
    } else {
      await openDependencies();
    }
    process.removeListener("SIGINT", abortStartup);
    process.removeListener("SIGTERM", abortStartup);
    if (command !== "serve") {
      const runtimeRole = process.env.FOLD_RUNTIME_ROLE;
      if (runtimeRole !== undefined) await grantPostgresRuntimePrivileges({ connectionString: databaseUrl!, schema, runtimeRole,
        ...(process.env.FOLD_RECOVERY_ROLE === undefined ? {} : { recoveryRole: process.env.FOLD_RECOVERY_ROLE }), embeddings: vectorRanker !== undefined });
      operations.close();
      await Promise.all([registry.close(), vectorRanker?.close(), tenantAdministration?.close(), postgresOperations?.close()]);
      console.log(JSON.stringify({ status: "completed", operation: command, schemaMode: "migrate", membershipsSeeded: startup.seedMemberships }));
      return;
    }
    server = createApiServer({
      authenticator,
      memberships: tenantAdministration === undefined
        ? directory!
        : new PostgresMembershipResolver(tenantAdministration),
      sdks: registry,
      memoryRanker: vectorRanker ?? new LocalLexicalMemoryRanker(),
      reasoners,
      ...(tenantAdministration === undefined ? {} : { tenantAdministration }),
      ...(clerkProvisioningWebhook === undefined ? {} : { identityProvisioningWebhook: clerkProvisioningWebhook }),
      ...(rateLimit === 0 ? {} : { rateLimiter: new FixedWindowRateLimiter(rateLimit) }),
      principalRateLimiter: new FixedWindowRateLimiter(nonNegativeIntegerFromEnvironment("FOLD_API_PRINCIPAL_RATE_LIMIT_PER_MINUTE", process.env.FOLD_API_PRINCIPAL_RATE_LIMIT_PER_MINUTE, 300)),
      tenantRateLimiter: new FixedWindowRateLimiter(nonNegativeIntegerFromEnvironment("FOLD_API_TENANT_RATE_LIMIT_PER_MINUTE", process.env.FOLD_API_TENANT_RATE_LIMIT_PER_MINUTE, 3_000)),
      operations,
      eventStreamMaxConnections: nonNegativeIntegerFromEnvironment("FOLD_API_STREAM_MAX_CONNECTIONS", process.env.FOLD_API_STREAM_MAX_CONNECTIONS, 100),
      eventStreamMaxPerPrincipal: nonNegativeIntegerFromEnvironment("FOLD_API_STREAM_MAX_PER_PRINCIPAL", process.env.FOLD_API_STREAM_MAX_PER_PRINCIPAL, 5),
      eventStreamMaxPerTenant: nonNegativeIntegerFromEnvironment("FOLD_API_STREAM_MAX_PER_TENANT", process.env.FOLD_API_STREAM_MAX_PER_TENANT, 25),
      ...(corsOrigins === undefined ? {} : { corsOrigins }),
      fleetOrphanAfterMs,
      reportError: () => console.error(JSON.stringify({ level: "error", code: "api_request_failed" })),
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, resolve);
    });
  } catch (error) {
    process.removeListener("SIGINT", abortStartup);
    process.removeListener("SIGTERM", abortStartup);
    operations.close();
    await Promise.all([registry.close(), vectorRanker?.close(), tenantAdministration?.close(), postgresOperations?.close()]);
    throw error;
  }
  console.log(`Fold API listening at http://${host}:${port}`);

  let closing = false;
  const close = () => {
    if (closing) return;
    closing = true;
    operations.close();
    const forceClose = setTimeout(() => server.closeAllConnections(), 10_000);
    forceClose.unref();
    server.close((error) => {
      clearTimeout(forceClose);
      void Promise.all([registry.close(), vectorRanker?.close(), tenantAdministration?.close(), postgresOperations?.close()]).then(() => {
        if (error !== undefined) {
          console.error(error);
          process.exitCode = 1;
        }
      }).catch((closeError: unknown) => {
        console.error(closeError);
        process.exitCode = 1;
      });
    });
    server.closeIdleConnections();
  };
  process.once("SIGINT", close);
  process.once("SIGTERM", close);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
