import {
  DiscordAPIError as DiscordJsApiError,
  HTTPError as DiscordJsHttpError,
  RateLimitError as DiscordJsRateLimitError,
  REST,
  type RESTOptions,
  type RequestData,
  RequestMethod,
  type ResponseLike,
  type RouteLike
} from "@discordjs/rest";
import { type SessionInfo, WebSocketManager, WebSocketShardEvents } from "@discordjs/ws";
import {
  ApplicationCommandOptionType,
  ChannelType,
  GatewayCloseCodes,
  GatewayDispatchEvents,
  GatewayIntentBits,
  GatewayOpcodes,
  InteractionResponseType,
  InteractionType,
  MessageFlags,
  MessageReferenceType,
  MessageType,
  Routes
} from "discord-api-types/v10";
import { getConfiguredBots, getEnabledBots, isBotEnabled } from "./config.js";
import { DISCORD_NO_MENTIONS } from "./redaction.js";
import type {
  AdapterConfig,
  BotConfig,
  BotRole,
  DiscordApi,
  DiscordApplication,
  DiscordBotConnectionState,
  DiscordBotStatus,
  DiscordInboundMessageEvent,
  DiscordInteraction,
  DiscordInteractionResponse,
  DiscordMessage,
  DiscordPostMessagePayload,
  DiscordPostMessageResult,
  DiscordSlashCommandDefinition,
  DiscordUser,
  GatewayReadyResult
} from "./types.js";

export type { GatewayReadyResult };

export const DISCORD_API_BASE = "https://discord.com/api/v10";
export const DISCORD_GATEWAY_DEFAULT_URL = "wss://gateway.discord.gg/?v=10&encoding=json";

// Canonical Discord v10 Gateway intent bitflags (from discord-api-types/v10)
export const DISCORD_INTENT_GUILDS = GatewayIntentBits.Guilds;
export const DISCORD_INTENT_GUILD_MESSAGES = GatewayIntentBits.GuildMessages;
export const DISCORD_INTENT_MESSAGE_CONTENT = GatewayIntentBits.MessageContent;

const FATAL_GATEWAY_CLOSE_CODES = new Set<number>([
  GatewayCloseCodes.AuthenticationFailed, // 4004
  GatewayCloseCodes.InvalidShard, // 4010
  GatewayCloseCodes.ShardingRequired, // 4011
  GatewayCloseCodes.InvalidAPIVersion, // 4012
  GatewayCloseCodes.InvalidIntents, // 4013
  GatewayCloseCodes.DisallowedIntents // 4014
]);

export function isFatalGatewayCloseCode(code: number): boolean {
  return FATAL_GATEWAY_CLOSE_CODES.has(code);
}

function isFatalGatewayErrorMessage(msg: string): boolean {
  return /Authentication failed|Disallowed intents|Invalid intents|Invalid shard|Sharding required|Invalid API version|\b4004\b|\b401[0-4]\b/i.test(
    msg
  );
}

const OPT_STRING = ApplicationCommandOptionType.String;

export const DEFAULT_PAPERCLIP_SLASH_COMMANDS: readonly DiscordSlashCommandDefinition[] = [
  {
    name: "task",
    description: "Create a governed Paperclip task and dedicated Discord thread",
    options: [
      { type: OPT_STRING, name: "project", description: "Allowlisted project alias", required: true },
      {
        type: OPT_STRING,
        name: "mode",
        description: "Workflow mode",
        required: true,
        choices: [
          { name: "discuss (read-only)", value: "discuss" },
          { name: "develop (executionPolicy)", value: "develop" },
          { name: "review (read-only)", value: "review" }
        ]
      },
      { type: OPT_STRING, name: "request", description: "Task requirement", required: true },
      { type: OPT_STRING, name: "base_sha", description: "Base commit SHA (for review)", required: false },
      { type: OPT_STRING, name: "head_sha", description: "Candidate head SHA (for review)", required: false }
    ]
  },
  {
    name: "status",
    description: "Show executor, reviewer, candidate SHA, sync cursor, pending ops, and bot/runner health"
  },
  {
    name: "pause",
    description: "Pause dispatch and request cancellation of running tasks in this thread",
    options: [{ type: OPT_STRING, name: "reason", description: "Pause reason", required: false }]
  },
  {
    name: "resume",
    description: "Safely resume this task after verifying no uncertain runs remain"
  },
  {
    name: "note",
    description: "Append a human note to the thread task (fallback when Message Content Intent is off)",
    options: [{ type: OPT_STRING, name: "content", description: "Note content", required: true }]
  }
];

export type DiscordErrorKind =
  | "rate_limited"
  | "transient"
  | "ambiguous"
  | "permanent"
  | "bot_unavailable"
  | "identity_mismatch"
  | "forbidden_role_action";

export type DiscordBotFaultSource =
  | "startup_verify"
  | "rest_auth"
  | "gateway_connect"
  | "gateway_socket"
  | "gateway_error"
  | "gateway_close"
  | "gateway_send"
  | "callback_ready"
  | "callback_disconnect"
  | "callback_message"
  | "callback_interaction"
  | "recovery_verify"
  | "poll_loop";

export interface DiscordBotFaultEvent {
  role: BotRole;
  source: DiscordBotFaultSource;
  error: string;
  fatal?: boolean;
  timestamp: string;
}

export interface BotVerificationFailure {
  role: BotRole;
  state: "disconnected" | "attention";
  kind: DiscordErrorKind;
  status?: number;
  retryable: boolean;
  error: string;
}

export interface ResilientBotVerificationResult {
  verified: Partial<Record<BotRole, { user: DiscordUser; application: DiscordApplication }>>;
  degraded: Partial<Record<BotRole, BotVerificationFailure>>;
  healthyRoles: BotRole[];
  degradedRoles: BotRole[];
}

export interface VerifyAllEnabledBotsOptions {
  /**
   * When true, non-identity-mismatch failures on optional/agent bots (codex, antigravity, muse)
   * isolate that bot into "disconnected" or "attention" instead of aborting startup.
   * Paperclip Bot failures and hard identity conflicts ALWAYS throw.
   */
  allowDegradedAgentBots?: boolean;
  onBotFault?: (fault: DiscordBotFaultEvent) => void | Promise<void>;
}

export class DiscordApiError extends Error {
  public readonly kind: DiscordErrorKind;
  public readonly botRole: BotRole;
  public readonly status?: number;
  public readonly retryAfterMs?: number;
  public readonly body?: unknown;

  constructor(params: {
    message: string;
    kind: DiscordErrorKind;
    botRole: BotRole;
    status?: number;
    retryAfterMs?: number;
    body?: unknown;
  }) {
    super(params.message);
    this.name = "DiscordApiError";
    this.kind = params.kind;
    this.botRole = params.botRole;
    this.status = params.status;
    this.retryAfterMs = params.retryAfterMs;
    this.body = params.body;
  }
}

export interface DiscordMultiBotClientOptions {
  config: AdapterConfig;
  tokens: Partial<Record<BotRole, string>>;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  onBotFault?: (fault: DiscordBotFaultEvent) => void | Promise<void>;
}

function splitDiscordApiBaseUrl(rawUrl: string): {
  api: string;
  version: string;
  versioned: boolean;
} {
  const trimmed = rawUrl.replace(/\/+$/, "");
  const match = /^(.*)\/v(\d+)$/.exec(trimmed);
  if (match && match[1] && match[2]) {
    return { api: match[1], version: match[2], versioned: true };
  }
  return { api: trimmed, version: "10", versioned: false };
}

function invokeFaultHandlerSafely(
  handler: ((fault: DiscordBotFaultEvent) => void | Promise<void>) | undefined,
  fault: DiscordBotFaultEvent
): void {
  if (!handler) return;
  try {
    const res = handler(fault);
    if (res && typeof (res as Promise<void>).then === "function") {
      void (res as Promise<void>).then(undefined, () => {});
    }
  } catch {
    // Fault handlers must never throw into callers or event loops
  }
}

function classifyAgentVerificationFailure(
  role: BotRole,
  err: unknown,
  secrets: readonly string[]
): BotVerificationFailure {
  const safeError = sanitizeDiscordErrorText(
    err instanceof Error ? err.message : String(err),
    secrets
  );
  if (err instanceof DiscordApiError) {
    const attention =
      err.status === 401 ||
      err.status === 403 ||
      err.kind === "bot_unavailable" ||
      err.kind === "permanent";
    return {
      role,
      state: attention ? "attention" : "disconnected",
      kind: err.kind,
      status: err.status,
      retryable: err.kind !== "identity_mismatch",
      error: safeError
    };
  }
  return { role, state: "disconnected", kind: "transient", retryable: true, error: safeError };
}

/** Rejects static duplicate botUserId, applicationId, paperclipAgentId, or token values across enabled bots. */
function assertNoStaticBotIdentityConflicts(
  config: AdapterConfig,
  tokens: Partial<Record<BotRole, string>>,
  setBotState: (role: BotRole, state: DiscordBotConnectionState, error?: string) => void
): void {
  const seen = {
    botUserId: new Map<string, BotRole>(),
    applicationId: new Map<string, BotRole>(),
    paperclipAgentId: new Map<string, BotRole>(),
    token: new Map<string, BotRole>()
  };

  const checkUnique = (
    bucket: Map<string, BotRole>,
    value: string | undefined,
    role: BotRole,
    formatConflict: (existing: BotRole) => string
  ): void => {
    const trimmed = value?.trim();
    if (!trimmed) return;
    const existing = bucket.get(trimmed);
    if (existing) {
      const msg = formatConflict(existing);
      setBotState(role, "attention", msg);
      throw new DiscordApiError({ message: msg, kind: "identity_mismatch", botRole: role });
    }
    bucket.set(trimmed, role);
  };

  for (const bot of getEnabledBots(config)) {
    checkUnique(
      seen.botUserId,
      bot.botUserId,
      bot.role,
      (prev) => `Duplicate configured Discord botUserId ${bot.botUserId} shared by ${prev} and ${bot.role}`
    );
    checkUnique(
      seen.applicationId,
      bot.applicationId,
      bot.role,
      (prev) =>
        `Duplicate configured Discord applicationId ${bot.applicationId} shared by ${prev} and ${bot.role}`
    );
    checkUnique(
      seen.paperclipAgentId,
      bot.paperclipAgentId,
      bot.role,
      (prev) =>
        `Duplicate configured paperclipAgentId ${bot.paperclipAgentId} shared by ${prev} and ${bot.role}`
    );
    checkUnique(
      seen.token,
      tokens[bot.role],
      bot.role,
      (prev) => `Duplicate Discord bot token shared by ${prev} and ${bot.role} (shared credentials forbidden)`
    );
  }
}

/**
 * Standalone resilient identity verification usable with DiscordMultiBotClient or any DiscordApi double.
 * - Hard fatal (throws): duplicate token/IDs, any live identity mismatch, or Paperclip Bot failure.
 * - Graceful isolation (returns degraded entry): single agent Bot transient 5xx/429/network or 401/missing token.
 */
export async function verifyBotIdentitiesResilient(
  discord: DiscordApi & {
    verifyBotIdentitiesResilient?: (
      options?: Pick<VerifyAllEnabledBotsOptions, "onBotFault">
    ) => Promise<ResilientBotVerificationResult>;
  },
  config: AdapterConfig,
  tokens: Partial<Record<BotRole, string>> = {},
  options: Pick<VerifyAllEnabledBotsOptions, "onBotFault"> = {}
): Promise<ResilientBotVerificationResult> {
  if (typeof discord.verifyBotIdentitiesResilient === "function") {
    return discord.verifyBotIdentitiesResilient(options);
  }
  return runResilientVerificationLoop(discord, config, tokens, {
    allowDegradedAgentBots: true,
    onBotFault: options.onBotFault
  });
}

async function runResilientVerificationLoop(
  discord: DiscordApi,
  config: AdapterConfig,
  tokens: Partial<Record<BotRole, string>>,
  options: VerifyAllEnabledBotsOptions
): Promise<ResilientBotVerificationResult> {
  const allowDegraded = options.allowDegradedAgentBots === true;
  const knownSecrets = Object.values(tokens).filter(
    (v): v is string => typeof v === "string" && v.trim().length > 0
  );

  assertNoStaticBotIdentityConflicts(config, tokens, (role, state, error) =>
    discord.setBotConnectionState(role, state, error)
  );

  const verified: Partial<Record<BotRole, { user: DiscordUser; application: DiscordApplication }>> =
    {};
  const degraded: Partial<Record<BotRole, BotVerificationFailure>> = {};
  const healthyRoles: BotRole[] = [];
  const degradedRoles: BotRole[] = [];
  const seenUserIds = new Map<string, BotRole>();
  const seenAppIds = new Map<string, BotRole>();

  // Verify sole manager bot ("paperclip") first before optional/agent bots
  const enabledBots = getEnabledBots(config).sort((a, b) =>
    a.role === "paperclip" ? -1 : b.role === "paperclip" ? 1 : 0
  );

  for (const bot of enabledBots) {
    try {
      const info = await discord.verifyBotIdentity(bot.role);
      const uid = String(info.user.id);
      const aid = String(info.application.id);

      if (seenUserIds.has(uid)) {
        const msg = `Duplicate live Discord bot user ID ${uid} shared by ${seenUserIds.get(uid)} and ${bot.role}`;
        discord.setBotConnectionState(bot.role, "attention", msg);
        throw new DiscordApiError({ message: msg, kind: "identity_mismatch", botRole: bot.role });
      }
      if (seenAppIds.has(aid)) {
        const msg = `Duplicate live Discord application ID ${aid} shared by ${seenAppIds.get(aid)} and ${bot.role}`;
        discord.setBotConnectionState(bot.role, "attention", msg);
        throw new DiscordApiError({ message: msg, kind: "identity_mismatch", botRole: bot.role });
      }

      seenUserIds.set(uid, bot.role);
      seenAppIds.set(aid, bot.role);
      verified[bot.role] = info;
      healthyRoles.push(bot.role);
    } catch (err) {
      const isIdentityMismatch = err instanceof DiscordApiError && err.kind === "identity_mismatch";
      if (!allowDegraded || bot.role === "paperclip" || isIdentityMismatch) {
        throw err;
      }

      const failure = classifyAgentVerificationFailure(bot.role, err, knownSecrets);
      discord.setBotConnectionState(bot.role, failure.state, failure.error);
      degraded[bot.role] = failure;
      degradedRoles.push(bot.role);
      invokeFaultHandlerSafely(options.onBotFault, {
        role: bot.role,
        source: "startup_verify",
        error: failure.error,
        fatal: false,
        timestamp: new Date().toISOString()
      });
    }
  }

  return { verified, degraded, healthyRoles, degradedRoles };
}

export function collectSecretValues(
  tokens: Partial<Record<BotRole, string>>,
  retiredSecrets: Iterable<string> = [],
  extraSecrets: readonly string[] = []
): string[] {
  const secrets = new Set<string>(retiredSecrets);
  for (const v of Object.values(tokens)) {
    if (typeof v === "string" && v.trim().length > 0) {
      secrets.add(v.trim());
    }
  }
  for (const s of extraSecrets) {
    if (typeof s === "string" && s.trim().length > 0) {
      secrets.add(s.trim());
    }
  }
  return Array.from(secrets);
}

export function findDuplicateBotTokenRole(
  config: AdapterConfig,
  tokens: Partial<Record<BotRole, string>>,
  role: BotRole,
  candidateToken: string
): BotRole | null {
  const trimmed = candidateToken.trim();
  if (!trimmed) return null;
  for (const other of getEnabledBots(config)) {
    if (other.role !== role && tokens[other.role]?.trim() === trimmed) {
      return other.role;
    }
  }
  return null;
}

export class DiscordMultiBotClient implements DiscordApi {
  private readonly config: AdapterConfig;
  private readonly tokens: Partial<Record<BotRole, string>>;
  private readonly retiredSecrets = new Set<string>();
  private readonly parsedApiBase: { api: string; version: string; versioned: boolean };
  private readonly fetchImpl?: typeof fetch;
  private readonly timeoutMs: number;
  private readonly onBotFault?: (fault: DiscordBotFaultEvent) => void | Promise<void>;
  private readonly faultListeners = new Set<(fault: DiscordBotFaultEvent) => void | Promise<void>>();
  private readonly statuses = new Map<BotRole, DiscordBotStatus>();
  private readonly restClients = new Map<BotRole, REST>();
  private readonly tokenGeneration = new Map<BotRole, number>();

  constructor(options: DiscordMultiBotClientOptions) {
    this.config = options.config;
    this.tokens = { ...options.tokens };
    this.parsedApiBase = splitDiscordApiBaseUrl(options.apiBaseUrl ?? DISCORD_API_BASE);
    this.fetchImpl = options.fetchImpl;
    this.timeoutMs = options.timeoutMs ?? 15000;
    this.onBotFault = options.onBotFault;

    const now = new Date().toISOString();
    for (const bot of getConfiguredBots(this.config)) {
      this.statuses.set(bot.role, {
        role: bot.role,
        enabled: isBotEnabled(bot, bot.role),
        state: "offline",
        verified: false,
        botUserId: bot.botUserId,
        applicationId: bot.applicationId,
        lastTransitionAt: now,
        authFailed: false
      });
    }
  }

  private collectKnownSecrets(extraSecrets: readonly string[] = []): string[] {
    return collectSecretValues(this.tokens, this.retiredSecrets, extraSecrets);
  }

  private emitBotFault(fault: DiscordBotFaultEvent): void {
    invokeFaultHandlerSafely(this.onBotFault, fault);
    for (const listener of this.faultListeners) {
      invokeFaultHandlerSafely(listener, fault);
    }
  }

  addBotFaultListener(listener: (fault: DiscordBotFaultEvent) => void | Promise<void>): void {
    this.faultListeners.add(listener);
  }

  removeBotFaultListener(listener: (fault: DiscordBotFaultEvent) => void | Promise<void>): void {
    this.faultListeners.delete(listener);
  }

  /**
   * Updates a bot's runtime credential with strict duplicate-token protection.
   * Caller must still verify live identity via `verifyBotIdentity(role)` before returning to `online`.
   */
  updateBotToken(role: BotRole, newToken: string): void {
    this.getBotConfigOrThrow(role);
    const trimmed = newToken.trim();
    if (!trimmed) {
      const msg = `Cannot update bot "${role}" with an empty Discord Bot token`;
      this.setBotConnectionState(role, "attention", msg, { authFailed: true });
      throw new DiscordApiError({
        message: msg,
        kind: "bot_unavailable",
        botRole: role
      });
    }

    const duplicateRole = findDuplicateBotTokenRole(this.config, this.tokens, role, trimmed);
    if (duplicateRole) {
      const msg = `Duplicate Discord bot token shared by ${duplicateRole} and ${role} (shared credentials forbidden)`;
      this.setBotConnectionState(role, "attention", msg, { authFailed: true });
      throw new DiscordApiError({
        message: msg,
        kind: "identity_mismatch",
        botRole: role
      });
    }

    const previousToken = this.tokens[role]?.trim();
    if (previousToken && previousToken !== trimmed) {
      this.retiredSecrets.add(previousToken);
    }
    this.tokens[role] = trimmed;
    this.tokenGeneration.set(role, (this.tokenGeneration.get(role) ?? 0) + 1);

    const existingRest = this.restClients.get(role);
    if (existingRest) {
      existingRest.setToken(trimmed);
    }
  }

  private getBotConfigOrThrow(role: BotRole): BotConfig {
    const bot = this.config.bots[role];
    if (!bot || !isBotEnabled(bot, role)) {
      throw new DiscordApiError({
        message: `Bot role "${role}" is not configured or not enabled`,
        kind: "bot_unavailable",
        botRole: role
      });
    }
    return bot;
  }

  private getBotTokenOrThrow(role: BotRole): string {
    this.getBotConfigOrThrow(role);
    const token = this.tokens[role]?.trim();
    if (!token) {
      throw new DiscordApiError({
        message: `Missing Discord Bot token for role "${role}"`,
        kind: "bot_unavailable",
        botRole: role
      });
    }
    return token;
  }

  /** Returns an isolated @discordjs/rest instance with independent rate-limit buckets per bot. */
  getRestClient(role: BotRole): REST {
    const token = this.getBotTokenOrThrow(role);
    let client = this.restClients.get(role);
    if (!client) {
      const fetchImpl = this.fetchImpl;
      const makeRequest: RESTOptions["makeRequest"] | undefined = fetchImpl
        ? async (url, init): Promise<ResponseLike> => {
            type FetchInit = NonNullable<Parameters<typeof fetch>[1]>;
            const res = await fetchImpl(url, {
              method: init.method,
              headers: init.headers as FetchInit["headers"],
              body: (init.body ?? undefined) as FetchInit["body"],
              signal: init.signal as AbortSignal | undefined
            });
            return res as unknown as ResponseLike;
          }
        : undefined;

      client = new REST({
        version: this.parsedApiBase.version,
        api: this.parsedApiBase.api,
        authPrefix: "Bot",
        timeout: this.timeoutMs,
        // Never blindly retry mutating POSTs on 5xx/timeout; Outbox handles delivery_unknown reconciliation
        retries: 0,
        offset: 0,
        // Surface RateLimitError immediately so durable per-lane Outbox schedules next_retry_at
        rejectOnRateLimit: () => true,
        userAgentAppendix: "paperclip-discord-team/v2026.1221.0",
        headers: { Accept: "application/json" },
        ...(makeRequest ? { makeRequest } : {})
      });
      this.restClients.set(role, client);
    }
    // Always ensure token is restored (note: @discordjs/rest clears token on HTTP 401)
    client.setToken(token);
    return client;
  }

  dispose(): void {
    for (const rest of this.restClients.values()) {
      rest.clearHashSweeper();
      rest.clearHandlerSweeper();
    }
    this.restClients.clear();
    this.faultListeners.clear();
  }

  getBotStatus(role: BotRole): DiscordBotStatus {
    const existing = this.statuses.get(role);
    if (existing) return { ...existing };
    return {
      role,
      enabled: false,
      state: "offline",
      verified: false,
      botUserId: "",
      applicationId: "",
      lastTransitionAt: new Date().toISOString(),
      authFailed: false
    };
  }

  getAllBotStatuses(): DiscordBotStatus[] {
    return Array.from(this.statuses.values()).map((s) => ({ ...s }));
  }

  setBotConnectionState(
    role: BotRole,
    state: DiscordBotConnectionState,
    error?: string,
    options?: { authFailed?: boolean }
  ): void {
    const prev = this.statuses.get(role);
    const bot = this.config.bots[role];
    const degraded = state === "disconnected" || state === "attention";
    const authFailed =
      options?.authFailed !== undefined
        ? options.authFailed
        : state === "online"
          ? false
          : state === "attention"
            ? Boolean(prev?.authFailed)
            : false;
    this.statuses.set(role, {
      role,
      enabled: bot ? isBotEnabled(bot, role) : false,
      state,
      verified: prev?.verified ?? false,
      botUserId: bot?.botUserId ?? prev?.botUserId ?? "",
      applicationId: bot?.applicationId ?? prev?.applicationId ?? "",
      lastError: error ? sanitizeDiscordErrorText(error, this.collectKnownSecrets()) : undefined,
      lastTransitionAt: new Date().toISOString(),
      degraded,
      authFailed,
      consecutiveFailures: degraded ? (prev?.consecutiveFailures ?? 0) + 1 : 0,
      nextRetryAt: degraded ? (prev?.nextRetryAt ?? null) : null
    });
  }

  private assertBotOperationalForSend(role: BotRole): void {
    this.getBotTokenOrThrow(role);
    const status = this.statuses.get(role);
    if (status && (status.state === "disconnected" || status.state === "attention")) {
      throw new DiscordApiError({
        message: `Bot "${role}" is currently ${status.state}; its queue is paused while other bots continue`,
        kind: "bot_unavailable",
        botRole: role
      });
    }
  }

  private async request<T>(
    role: BotRole,
    method: RequestMethod,
    route: RouteLike,
    options: {
      body?: unknown;
      query?: URLSearchParams;
      isMutatingPost?: boolean;
      auth?: boolean;
      treat401AsBotAuthFailure?: boolean;
      extraSecrets?: readonly string[];
    } = {}
  ): Promise<T> {
    const rest = this.getRestClient(role);
    const reqTokenGen = this.tokenGeneration.get(role) ?? 0;
    const safePath = sanitizeDiscordPath(route);
    const requestData: RequestData = {
      versioned: this.parsedApiBase.versioned,
      ...(options.auth !== undefined ? { auth: options.auth } : {}),
      ...(options.body !== undefined ? { body: options.body } : {}),
      ...(options.query ? { query: options.query } : {})
    };

    try {
      return (await rest.request({ ...requestData, fullRoute: route, method })) as T;
    } catch (err) {
      if (err instanceof DiscordApiError) throw err;

      if (err instanceof DiscordJsRateLimitError) {
        const rawRetryMs = err.retryAfter > 0 ? err.retryAfter : err.timeToReset;
        const retryAfterMs =
          Number.isFinite(rawRetryMs) && rawRetryMs > 0
            ? Math.max(100, Math.ceil(rawRetryMs))
            : 1000;
        throw new DiscordApiError({
          message: `Discord rate limited (${role}) on ${method} ${safePath}; retry after ${retryAfterMs}ms`,
          kind: "rate_limited",
          botRole: role,
          status: 429,
          retryAfterMs,
          body: { global: err.global, scope: err.scope, retry_after: retryAfterMs / 1000 }
        });
      }

      if (err instanceof DiscordJsApiError) {
        const isBotAuthFailure =
          err.status === 401 &&
          options.auth !== false &&
          options.treat401AsBotAuthFailure !== false;
        if (isBotAuthFailure && (this.tokenGeneration.get(role) ?? 0) === reqTokenGen) {
          const reason = `HTTP 401 Unauthorized on ${safePath}`;
          this.setBotConnectionState(role, "attention", reason, { authFailed: true });
          this.emitBotFault({
            role,
            source: "rest_auth",
            error: reason,
            fatal: true,
            timestamp: new Date().toISOString()
          });
        }
        throw new DiscordApiError({
          message: `Discord ${method} ${safePath} failed for ${role} with HTTP ${err.status}`,
          kind: isBotAuthFailure ? "bot_unavailable" : "permanent",
          botRole: role,
          status: err.status,
          body: err.rawError
        });
      }

      if (err instanceof DiscordJsHttpError) {
        const kind: DiscordErrorKind =
          err.status >= 500
            ? options.isMutatingPost &&
              (err.status === 502 || err.status === 503 || err.status === 504)
              ? "ambiguous"
              : "transient"
            : "permanent";
        throw new DiscordApiError({
          message: `Discord ${method} ${safePath} failed for ${role} with HTTP ${err.status}`,
          kind,
          botRole: role,
          status: err.status
        });
      }

      const safeMessage = sanitizeDiscordErrorText(
        err instanceof Error ? err.message : String(err),
        this.collectKnownSecrets(options.extraSecrets)
      );
      throw new DiscordApiError({
        message: `Discord ${method} ${safePath} transport/timeout error for ${role}: ${safeMessage}`,
        kind: options.isMutatingPost ? "ambiguous" : "transient",
        botRole: role
      });
    }
  }

  async verifyBotIdentity(
    role: BotRole
  ): Promise<{ user: DiscordUser; application: DiscordApplication }> {
    const bot = this.getBotConfigOrThrow(role);
    const token = this.getBotTokenOrThrow(role);
    const duplicateRole = findDuplicateBotTokenRole(this.config, this.tokens, role, token);
    if (duplicateRole) {
      const msg = `Duplicate Discord bot token shared by ${duplicateRole} and ${role} (shared credentials forbidden)`;
      this.setBotConnectionState(role, "attention", msg, { authFailed: true });
      throw new DiscordApiError({ message: msg, kind: "identity_mismatch", botRole: role });
    }

    const verifyTokenGen = this.tokenGeneration.get(role) ?? 0;
    let user: DiscordUser;
    let application: DiscordApplication;
    try {
      user = await this.request<DiscordUser>(role, RequestMethod.Get, Routes.user());
      application = await this.request<DiscordApplication>(
        role,
        RequestMethod.Get,
        Routes.oauth2CurrentApplication()
      );
    } catch (err) {
      if ((this.tokenGeneration.get(role) ?? 0) === verifyTokenGen) {
        const failure = classifyAgentVerificationFailure(role, err, this.collectKnownSecrets());
        const authFailed =
          err instanceof DiscordApiError &&
          (err.status === 401 ||
            err.status === 403 ||
            err.kind === "identity_mismatch" ||
            err.kind === "bot_unavailable");
        this.setBotConnectionState(role, failure.state, failure.error, { authFailed });
      }
      throw err;
    }

    const mismatches: string[] = [];
    if (String(user.id) !== bot.botUserId) {
      mismatches.push(`expected botUserId=${bot.botUserId}, got ${String(user.id)}`);
    }
    if (String(application.id) !== bot.applicationId) {
      mismatches.push(`expected applicationId=${bot.applicationId}, got ${String(application.id)}`);
    }
    if (user.bot === false) {
      mismatches.push("credential does not belong to a Discord Bot user (user automation forbidden)");
    }

    if (mismatches.length > 0) {
      const msg = `Bot "${role}" identity verification failed: ${mismatches.join("; ")}`;
      if ((this.tokenGeneration.get(role) ?? 0) === verifyTokenGen) {
        this.setBotConnectionState(role, "attention", msg, { authFailed: true });
      }
      throw new DiscordApiError({ message: msg, kind: "identity_mismatch", botRole: role });
    }

    if ((this.tokenGeneration.get(role) ?? 0) === verifyTokenGen) {
      const prev = this.statuses.get(role);
      const keepDegraded = prev?.state === "disconnected" || prev?.state === "attention";
      this.statuses.set(role, {
        role,
        enabled: true,
        state: keepDegraded ? prev.state : "online",
        verified: true,
        botUserId: String(user.id),
        applicationId: String(application.id),
        lastError: keepDegraded ? prev.lastError : undefined,
        lastTransitionAt: new Date().toISOString(),
        degraded: keepDegraded,
        authFailed: keepDegraded ? Boolean(prev.authFailed) : false,
        consecutiveFailures: keepDegraded ? (prev.consecutiveFailures ?? 0) : 0,
        nextRetryAt: keepDegraded ? (prev.nextRetryAt ?? null) : null
      });
    }

    return { user, application };
  }

  async verifyBotIdentitiesResilient(
    options: Pick<VerifyAllEnabledBotsOptions, "onBotFault"> = {}
  ): Promise<ResilientBotVerificationResult> {
    return runResilientVerificationLoop(this, this.config, this.tokens, {
      allowDegradedAgentBots: true,
      onBotFault: options.onBotFault ?? this.onBotFault
    });
  }

  async verifyAllEnabledBots(
    options: VerifyAllEnabledBotsOptions = {}
  ): Promise<Partial<Record<BotRole, { user: DiscordUser; application: DiscordApplication }>>> {
    const outcome = await runResilientVerificationLoop(this, this.config, this.tokens, {
      allowDegradedAgentBots: options.allowDegradedAgentBots === true,
      onBotFault: options.onBotFault ?? this.onBotFault
    });
    return outcome.verified;
  }

  async registerGuildCommands(
    guildId: string,
    commands: DiscordSlashCommandDefinition[]
  ): Promise<void> {
    // Sole command owner invariant: ONLY Paperclip Bot registers slash commands
    const paperclipBot = this.getBotConfigOrThrow("paperclip");
    await this.request(
      "paperclip",
      RequestMethod.Put,
      Routes.applicationGuildCommands(paperclipBot.applicationId, guildId),
      { body: commands }
    );
  }

  async createThread(
    parentChannelId: string,
    name: string,
    options: { autoArchiveDuration?: number; startMessageId?: string } = {}
  ): Promise<{ id: string; name: string; parentId: string }> {
    // Sole thread creator invariant: ONLY Paperclip Bot creates threads
    this.assertBotOperationalForSend("paperclip");
    const safeName = name.trim().slice(0, 100) || "paperclip-task";
    const autoArchiveDuration = options.autoArchiveDuration ?? 1440;
    const body = options.startMessageId
      ? { name: safeName, auto_archive_duration: autoArchiveDuration }
      : { name: safeName, auto_archive_duration: autoArchiveDuration, type: ChannelType.PublicThread };

    const data = await this.request<Record<string, unknown>>(
      "paperclip",
      RequestMethod.Post,
      Routes.threads(parentChannelId, options.startMessageId),
      { body, isMutatingPost: true }
    );

    return {
      id: String(data.id),
      name: String(data.name ?? safeName),
      parentId: String(data.parent_id ?? parentChannelId)
    };
  }

  private toMessageResult(
    bot: BotConfig,
    channelId: string,
    fallbackId: string,
    payload: DiscordPostMessagePayload,
    data: Record<string, unknown>
  ): DiscordPostMessageResult {
    const authorObj = data.author as { id?: string } | undefined;
    return {
      id: String(data.id ?? fallbackId),
      channelId: String(data.channel_id ?? channelId),
      authorId: String(authorObj?.id ?? bot.botUserId),
      content: String(data.content ?? payload.content),
      allowedMentions: DISCORD_NO_MENTIONS
    };
  }

  async postMessage(
    role: BotRole,
    channelId: string,
    payload: DiscordPostMessagePayload
  ): Promise<DiscordPostMessageResult> {
    this.assertBotOperationalForSend(role);
    const bot = this.getBotConfigOrThrow(role);
    // ALWAYS enforce allowed_mentions: { parse: [] } on every Discord POST
    const body: Record<string, unknown> = {
      content: payload.content,
      allowed_mentions: DISCORD_NO_MENTIONS,
      ...(payload.components?.length ? { components: payload.components } : {})
    };
    const data = await this.request<Record<string, unknown>>(
      role,
      RequestMethod.Post,
      Routes.channelMessages(channelId),
      { body, isMutatingPost: true }
    );
    return this.toMessageResult(bot, channelId, "", payload, data);
  }

  async editMessage(
    role: BotRole,
    channelId: string,
    messageId: string,
    payload: DiscordPostMessagePayload
  ): Promise<DiscordPostMessageResult> {
    this.assertBotOperationalForSend(role);
    const bot = this.getBotConfigOrThrow(role);
    // ALWAYS enforce allowed_mentions: { parse: [] } on every Discord PATCH/edit (DESIGN.md §3)
    const body: Record<string, unknown> = {
      content: payload.content,
      allowed_mentions: DISCORD_NO_MENTIONS,
      ...(payload.components !== undefined ? { components: payload.components } : {})
    };
    const data = await this.request<Record<string, unknown>>(
      role,
      RequestMethod.Patch,
      Routes.channelMessage(channelId, messageId),
      { body }
    );
    return this.toMessageResult(bot, channelId, messageId, payload, data);
  }

  async deleteMessage(role: BotRole, channelId: string, messageId: string): Promise<void> {
    this.assertBotOperationalForSend(role);
    await this.request(role, RequestMethod.Delete, Routes.channelMessage(channelId, messageId));
  }

  async listChannelMessages(
    role: BotRole,
    channelId: string,
    options: { after?: string; before?: string; limit?: number } = {}
  ): Promise<DiscordMessage[]> {
    const query = new URLSearchParams();
    query.set("limit", String(Math.min(Math.max(options.limit ?? 50, 1), 100)));
    if (options.after) query.set("after", options.after);
    if (options.before) query.set("before", options.before);

    const rawList = await this.request<Array<Record<string, unknown>>>(
      role,
      RequestMethod.Get,
      Routes.channelMessages(channelId),
      { query }
    );
    if (!Array.isArray(rawList)) throw new Error("Invalid Discord message history");
    return rawList.map(normalizeWireDiscordMessage);
  }

  async respondToInteraction(
    role: BotRole,
    interactionId: string,
    interactionToken: string,
    payload: DiscordInteractionResponse
  ): Promise<void> {
    if (role !== "paperclip") {
      throw new DiscordApiError({
        message: `Only Paperclip Bot may respond to interactions; refused for role "${role}"`,
        kind: "forbidden_role_action",
        botRole: role
      });
    }

    const body = payload.deferred
      ? {
          type: InteractionResponseType.DeferredChannelMessageWithSource,
          data: payload.ephemeral ? { flags: MessageFlags.Ephemeral } : {}
        }
      : {
          type: InteractionResponseType.ChannelMessageWithSource,
          data: {
            content: payload.content ?? "",
            allowed_mentions: DISCORD_NO_MENTIONS,
            ...(payload.ephemeral ? { flags: MessageFlags.Ephemeral } : {}),
            ...(payload.components?.length ? { components: payload.components } : {})
          }
        };

    await this.request(
      "paperclip",
      RequestMethod.Post,
      Routes.interactionCallback(interactionId, interactionToken),
      {
        body,
        treat401AsBotAuthFailure: false,
        extraSecrets: interactionToken ? [interactionToken] : undefined
      }
    );
  }

  async editOriginalInteractionResponse(
    interactionToken: string,
    payload: DiscordInteractionResponse
  ): Promise<void> {
    const paperclipBot = this.getBotConfigOrThrow("paperclip");
    const body: Record<string, unknown> = {
      content: payload.content ?? "",
      allowed_mentions: DISCORD_NO_MENTIONS,
      ...(payload.components !== undefined ? { components: payload.components } : {})
    };

    await this.request(
      "paperclip",
      RequestMethod.Patch,
      Routes.webhookMessage(paperclipBot.applicationId, interactionToken, "@original"),
      {
        body,
        auth: false,
        extraSecrets: interactionToken ? [interactionToken] : undefined
      }
    );
  }
}

export function sanitizeDiscordPath(path: string): string {
  return path
    .replace(/(\/interactions\/[^/]+\/)([^/?#\s"'<>]+)/g, "$1[REDACTED]")
    .replace(/(\/webhooks\/[^/]+\/)([^/?#\s"'<>]+)/g, "$1[REDACTED]");
}

export function sanitizeDiscordErrorText(text: string, secrets: readonly string[] = []): string {
  let out = sanitizeDiscordPath(text);
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      out = out.split(secret).join("[REDACTED_SECRET]");
    }
  }
  return out;
}

// Discord reply pings can be disabled. Bind the recipient to the original
// wire reference, without adding mentions or copying quoted text into content.
function verifiedBotReply(
  raw: Record<string, unknown>,
  target: Record<string, unknown> | null | undefined,
  author: Record<string, unknown> | undefined
): string | undefined {
  if (raw.type !== MessageType.Reply || !target || author?.bot !== true || author.system) return;
  const ref = raw.message_reference as Record<string, unknown> | undefined;
  const sender = raw.author as Record<string, unknown> | undefined;
  if (!ref || !sender || sender.bot || sender.system || raw.webhook_id || target.webhook_id) return;
  if (target.type != null && target.type !== MessageType.Default && target.type !== MessageType.Reply) return;
  const snowflake = (id: unknown): id is string => typeof id === "string" && /^\d{17,20}$/.test(id);
  if (!snowflake(raw.id) || !snowflake(raw.channel_id) || !snowflake(target.id) || !snowflake(author.id) ||
      ref.message_id !== target.id || BigInt(target.id) >= BigInt(raw.id) ||
      ref.channel_id !== raw.channel_id || target.channel_id !== raw.channel_id) return;
  const guild = raw.guild_id ?? raw.guildId;
  if ([ref, target].some(item => item.guild_id != null && item.guild_id !== guild)) return;
  for (const message of [raw, target]) {
    const reference = message.message_reference as Record<string, unknown> | undefined;
    if ((reference?.type ?? MessageReferenceType.Default) !== MessageReferenceType.Default ||
        (message.message_snapshots as unknown[] | undefined)?.length ||
        (typeof message.flags === "number" && (message.flags & MessageFlags.HasSnapshot))) return;
  }
  return author.id;
}

export function normalizeWireDiscordMessage(raw: Record<string, unknown>): DiscordMessage {
  const authorRaw = (raw.author ?? {}) as Record<string, unknown>;
  const refRaw = raw.referenced_message as Record<string, unknown> | null | undefined;
  const refAuthorRaw = refRaw?.author as Record<string, unknown> | undefined;
  const verifiedReplyAuthorId = verifiedBotReply(raw, refRaw, refAuthorRaw);
  const mentionsRaw = Array.isArray(raw.mentions)
    ? (raw.mentions as Array<Record<string, unknown>>)
    : [];

  return {
    id: String(raw.id ?? ""),
    channelId: String(raw.channel_id ?? raw.channelId ?? ""),
    guildId: raw.guild_id ? String(raw.guild_id) : raw.guildId ? String(raw.guildId) : undefined,
    content: typeof raw.content === "string" ? raw.content : "",
    ...(raw.edited_timestamp ? { editedTimestamp: String(raw.edited_timestamp) } : {}),
    ...(Array.isArray(raw.attachments) && raw.attachments.length
      ? {
          attachments: raw.attachments.map((value: unknown) => {
            const item = (value ?? {}) as Record<string, unknown>;
            return {
              id: typeof item.id === "string" ? item.id : "",
              filename: typeof item.filename === "string" ? item.filename : "",
              size: typeof item.size === "number" ? item.size : -1,
              url: typeof item.url === "string" ? item.url : ""
            };
          })
        }
      : {}),
    author: {
      id: String(authorRaw.id ?? ""),
      username: String(authorRaw.username ?? ""),
      bot: Boolean(authorRaw.bot),
      system: Boolean(authorRaw.system)
    },
    webhookId: raw.webhook_id ? String(raw.webhook_id) : null,
    type: typeof raw.type === "number" ? raw.type : 0,
    timestamp: typeof raw.timestamp === "string" ? raw.timestamp : new Date().toISOString(),
    mentions: mentionsRaw.map((u) => ({
      id: String(u.id ?? ""),
      username: String(u.username ?? ""),
      bot: Boolean(u.bot),
      system: Boolean(u.system)
    })),
    mentionRoles: Array.isArray(raw.mention_roles) ? raw.mention_roles.map(String) : [],
    mentionEveryone: Boolean(raw.mention_everyone),
    ...(verifiedReplyAuthorId ? { verifiedReplyAuthorId } : {}),
    referencedMessage: refRaw
      ? {
          id: String(refRaw.id ?? ""),
          author: refAuthorRaw
            ? {
                id: String(refAuthorRaw.id ?? ""),
                username: String(refAuthorRaw.username ?? ""),
                bot: Boolean(refAuthorRaw.bot),
                system: Boolean(refAuthorRaw.system)
              }
            : null
        }
      : null
  };
}

// ---------- Fault-Isolated Gateway v10 Session (@discordjs/ws + Thin Test Transport Shim) ----------

export interface GatewayWebSocketLike {
  readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: "close", listener: (ev: { code?: number; reason?: string }) => void): void;
  addEventListener(type: "error", listener: (ev: unknown) => void): void;
}

export interface DiscordGatewayManagerLike {
  on(event: string, listener: (...args: any[]) => void): unknown;
  connect(): Promise<void>;
  destroy(options?: { code?: number; reason?: string }): PromiseLike<void> | void;
}

export interface DiscordGatewaySessionOptions {
  role: BotRole;
  token: string;
  hasMessageContentIntent: boolean;
  gatewayUrl?: string;
  /** Optional isolated @discordjs/rest instance for @discordjs/ws WebSocketManager */
  rest?: REST;
  /** Optional WebSocketManager factory for offline testing of the @discordjs/ws adapter path */
  createWebSocketManager?: (params: {
    role: BotRole;
    token: string;
    intents: number;
    rest: REST;
  }) => DiscordGatewayManagerLike;
  /** Optional raw WebSocket test-transport factory for deterministic synchronous unit tests */
  createWebSocket?: (url: string) => GatewayWebSocketLike;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  onReady?: (role: BotRole) => void | Promise<void>;
  onDisconnect?: (role: BotRole, reason: string) => void | Promise<void>;
  onMessageCreate?: (event: DiscordInboundMessageEvent) => void | Promise<void>;
  onInteractionCreate?: (interaction: DiscordInteraction) => void | Promise<void>;
  onBotError?: (fault: DiscordBotFaultEvent) => void | Promise<void>;
}

export class DiscordGatewaySession {
  private readonly options: DiscordGatewaySessionOptions;
  private readonly sessionStore = new Map<number, SessionInfo>();
  private readonly pendingCallbacks = new Set<Promise<void>>();
  private readonly readyWaiters = new Set<(result: GatewayReadyResult) => void>();
  private manager: DiscordGatewayManagerLike | null = null;
  private ownedRest: REST | null = null;
  private testWs: GatewayWebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private epoch = 0;
  private reconnectAttempt = 0;
  // A fresh READY may reuse this session object after Discord invalidates its
  // resume token. Unlike RESUMED, READY does not replay the missed messages.
  private generation = 0;
  get readyGeneration(): number {
    return this.generation;
  }

  private readyState: "idle" | "pending" | "ready" | "failed" = "idle";
  private readyResult: GatewayReadyResult | null = null;

  constructor(options: DiscordGatewaySessionOptions) {
    this.options = options;
  }

  private getIntents(): number {
    return (
      GatewayIntentBits.Guilds |
      GatewayIntentBits.GuildMessages |
      (this.options.hasMessageContentIntent ? GatewayIntentBits.MessageContent : 0)
    );
  }

  private flushReadyWaiters(result: GatewayReadyResult): void {
    if (this.readyWaiters.size === 0) return;
    const waiters = Array.from(this.readyWaiters);
    this.readyWaiters.clear();
    for (const resolve of waiters) {
      resolve({ ...result });
    }
  }

  private settleReady(expectedEpoch: number, event: "ready" | "resumed"): void {
    if (this.stopped || expectedEpoch !== this.epoch) return;
    if (event === "ready") this.generation++;
    this.readyState = "ready";
    const result: GatewayReadyResult = { ok: true, event };
    this.readyResult = result;
    this.flushReadyWaiters(result);
  }

  private failReady(
    expectedEpoch: number,
    failure: { reason: string; fatal: boolean; closeCode?: number | null }
  ): void {
    if (expectedEpoch !== this.epoch) return;
    const result: GatewayReadyResult = {
      ok: false,
      reason: sanitizeDiscordErrorText(failure.reason, [this.options.token]),
      fatal: failure.fatal,
      ...(failure.closeCode !== undefined ? { closeCode: failure.closeCode } : {})
    };
    this.readyState = "failed";
    this.readyResult = result;
    this.flushReadyWaiters(result);
  }

  /**
   * Resolves once the current session epoch reaches Gateway READY/RESUMED, or fails on
   * close, error, connect rejection, stop, or timeout (tearing down a hung session on timeout).
   */
  waitForReady(timeoutMs = 15_000): Promise<GatewayReadyResult> {
    if (this.stopped) {
      return Promise.resolve(
        this.readyResult && !this.readyResult.ok
          ? { ...this.readyResult }
          : { ok: false, reason: "stopped", fatal: false }
      );
    }
    if (this.readyState === "ready" && this.readyResult?.ok) {
      return Promise.resolve({ ...this.readyResult });
    }
    if (this.readyState === "failed" && this.readyResult && !this.readyResult.ok) {
      return Promise.resolve({ ...this.readyResult });
    }
    if (this.readyState === "idle") {
      return Promise.resolve({ ok: false, reason: "not_started", fatal: false });
    }

    const expectedEpoch = this.epoch;
    return new Promise<GatewayReadyResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waiter = (result: GatewayReadyResult): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        resolve(result);
      };
      this.readyWaiters.add(waiter);

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        timer = setTimeout(() => {
          timer = null;
          if (!this.readyWaiters.has(waiter)) return;
          this.failReady(expectedEpoch, {
            reason: "gateway_ready_timeout",
            fatal: false
          });
          if (!this.stopped && expectedEpoch === this.epoch) {
            this.stop();
          }
        }, timeoutMs);
        timer.unref?.();
      }
    });
  }

  start(): void {
    if (this.readyWaiters.size > 0) {
      this.failReady(this.epoch, { reason: "restarted", fatal: false });
    }
    this.stopped = false;
    this.epoch += 1;
    this.readyState = "pending";
    this.readyResult = null;
    this.clearReconnectTimer();

    if (this.options.createWebSocket) {
      this.connectTestWebSocket(
        this.options.gatewayUrl ?? DISCORD_GATEWAY_DEFAULT_URL,
        this.epoch
      );
      return;
    }

    this.connectManagedGateway(this.epoch);
  }

  stop(): void {
    this.stopped = true;
    this.clearReconnectTimer();
    if (this.readyState !== "failed") {
      this.failReady(this.epoch, { reason: "stopped", fatal: false });
    } else if (this.readyWaiters.size > 0) {
      this.flushReadyWaiters(this.readyResult ?? { ok: false, reason: "stopped", fatal: false });
    }

    if (this.testWs) {
      try {
        this.testWs.close(1000, "adapter shutdown");
      } catch (err) {
        this.reportFault("gateway_close", err);
      }
      this.testWs = null;
    }

    const currentManager = this.manager;
    this.manager = null;
    this.epoch += 1;

    if (currentManager) {
      try {
        const res = currentManager.destroy({ code: 1000, reason: "adapter shutdown" });
        if (res && typeof res.then === "function") {
          void Promise.resolve(res).then(undefined, (err: unknown) => {
            this.reportFault("gateway_close", err);
          });
        }
      } catch (err) {
        this.reportFault("gateway_close", err);
      }
    }

    if (this.ownedRest) {
      this.ownedRest.clearHashSweeper();
      this.ownedRest.clearHandlerSweeper();
      this.ownedRest = null;
    }
  }

  /** Awaits all currently in-flight async event callbacks (useful for deterministic fault tests). */
  async flushCallbacks(): Promise<void> {
    while (this.pendingCallbacks.size > 0) {
      await Promise.allSettled(Array.from(this.pendingCallbacks));
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private reportFault(
    source: DiscordBotFaultSource,
    err: unknown,
    fatal = false
  ): DiscordBotFaultEvent {
    const fault: DiscordBotFaultEvent = {
      role: this.options.role,
      source,
      error: sanitizeDiscordErrorText(err instanceof Error ? err.message : String(err), [
        this.options.token
      ]),
      fatal,
      timestamp: new Date().toISOString()
    };
    invokeFaultHandlerSafely(this.options.onBotError, fault);
    return fault;
  }

  private invokeSafe(
    source: DiscordBotFaultSource,
    fn: (() => void | Promise<void>) | undefined
  ): void {
    if (!fn) return;
    let result: void | Promise<void>;
    try {
      result = fn();
    } catch (err) {
      this.reportFault(source, err);
      return;
    }
    if (result && typeof (result as Promise<void>).then === "function") {
      const tracked = (result as Promise<void>)
        .then(undefined, (err: unknown) => {
          this.reportFault(source, err);
        })
        .finally(() => {
          this.pendingCallbacks.delete(tracked);
        });
      this.pendingCallbacks.add(tracked);
    }
  }

  private scheduleReconnect(expectedEpoch: number, action: () => void): void {
    if (this.stopped || expectedEpoch !== this.epoch) return;
    this.reconnectAttempt += 1;
    const baseMs = this.options.reconnectBaseDelayMs ?? 1000;
    const maxMs = this.options.reconnectMaxDelayMs ?? 30000;
    const delayMs = Math.min(maxMs, baseMs * Math.pow(2, Math.min(this.reconnectAttempt - 1, 5)));
    this.clearReconnectTimer();
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped && expectedEpoch === this.epoch) {
        action();
      }
    }, delayMs);
    this.reconnectTimer.unref?.();
  }

  // ---------- Production Gateway Path backed by @discordjs/ws WebSocketManager ----------

  private connectManagedGateway(expectedEpoch: number): void {
    if (this.stopped || expectedEpoch !== this.epoch) return;
    if (this.readyState === "failed") {
      this.readyState = "pending";
      this.readyResult = null;
    }

    const rest =
      this.options.rest ??
      (this.ownedRest ??= new REST({ version: "10" }).setToken(this.options.token));
    const intents = this.getIntents();

    let manager: DiscordGatewayManagerLike;
    try {
      manager = this.options.createWebSocketManager
        ? this.options.createWebSocketManager({
            role: this.options.role,
            token: this.options.token,
            intents,
            rest
          })
        : new WebSocketManager({
            token: this.options.token,
            intents,
            rest,
            shardCount: 1,
            shardIds: [0],
            // Isolated per-bot session store (overrides @discordjs/ws module-global default)
            retrieveSessionInfo: (shardId) => this.sessionStore.get(shardId) ?? null,
            updateSessionInfo: (shardId, info) => {
              if (info) this.sessionStore.set(shardId, info);
              else this.sessionStore.delete(shardId);
            }
          });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fatal = isFatalGatewayErrorMessage(msg);
      this.failReady(expectedEpoch, { reason: msg, fatal });
      const fault = this.reportFault("gateway_connect", err, fatal);
      if (this.stopped || expectedEpoch !== this.epoch) return;
      this.invokeSafe("callback_disconnect", () =>
        this.options.onDisconnect?.(this.options.role, fault.error)
      );
      if (!fatal) {
        this.scheduleReconnect(expectedEpoch, () => this.connectManagedGateway(expectedEpoch));
      }
      return;
    }

    this.manager = manager;
    let managerReadyObserved = false;
    let managerFailed = false;
    const isCurrentManager = (): boolean =>
      !this.stopped && expectedEpoch === this.epoch && this.manager === manager;

    const onShardReady = (event: "ready" | "resumed"): void => {
      if (!isCurrentManager()) return;
      managerReadyObserved = true;
      managerFailed = false;
      this.reconnectAttempt = 0;
      this.settleReady(expectedEpoch, event);
      this.invokeSafe("callback_ready", () => this.options.onReady?.(this.options.role));
    };

    manager.on(WebSocketShardEvents.Ready, () => onShardReady("ready"));
    manager.on(WebSocketShardEvents.Resumed, () => onShardReady("resumed"));

    manager.on(WebSocketShardEvents.Dispatch, (payload: { t?: string; d?: unknown }) => {
      if (!isCurrentManager() || !payload?.t) return;
      if (payload.t === GatewayDispatchEvents.Ready || payload.t === GatewayDispatchEvents.Resumed) {
        return;
      }
      this.dispatchGatewayEvent(payload.t, payload.d, expectedEpoch);
    });

    manager.on(WebSocketShardEvents.Closed, (code: number) => {
      if (!isCurrentManager()) return;
      const numericCode = typeof code === "number" ? code : 0;
      const reason = `Gateway closed (code=${numericCode})`;
      const fatal = isFatalGatewayCloseCode(numericCode);
      managerFailed = true;
      this.failReady(expectedEpoch, { reason, fatal, closeCode: numericCode });
      if (fatal) {
        this.reportFault("gateway_close", new Error(reason), true);
      }
      if (!isCurrentManager()) return;
      this.invokeSafe("callback_disconnect", () =>
        this.options.onDisconnect?.(this.options.role, reason)
      );
    });

    manager.on(WebSocketShardEvents.SocketError, (err: unknown) => {
      if (!isCurrentManager()) return;
      const msg = err instanceof Error ? err.message : String(err);
      if (this.readyState === "pending") {
        managerFailed = true;
        this.failReady(expectedEpoch, { reason: msg, fatal: isFatalGatewayErrorMessage(msg) });
      }
      this.reportFault("gateway_socket", err, false);
    });

    manager.on(WebSocketShardEvents.Error, (err: unknown) => {
      if (!isCurrentManager()) return;
      const msg = err instanceof Error ? err.message : String(err);
      const fatal = isFatalGatewayErrorMessage(msg);
      managerFailed = true;
      this.failReady(expectedEpoch, { reason: msg, fatal });
      const fault = this.reportFault("gateway_error", err, fatal);
      if (!isCurrentManager()) return;
      this.invokeSafe("callback_disconnect", () =>
        this.options.onDisconnect?.(this.options.role, fault.error)
      );
    });

    void manager.connect().then(
      () => {
        if (!isCurrentManager()) return;
        // Per @discordjs/ws WebSocketManager.connect(), fulfillment guarantees initial Ready/Resumed.
        // Real WebSocketManager emits Ready/Resumed before resolving (managerReadyObserved=true);
        // offline test doubles whose connect() resolves cleanly settle readiness here.
        if (!managerReadyObserved && !managerFailed) {
          this.reconnectAttempt = 0;
          this.settleReady(expectedEpoch, "ready");
        }
      },
      (err: unknown) => {
        if (!isCurrentManager()) return;
        const msg = err instanceof Error ? err.message : String(err);
        const fatal =
          (err instanceof DiscordJsApiError && err.status === 401) ||
          (err instanceof DiscordApiError &&
            (err.status === 401 || err.kind === "identity_mismatch")) ||
          isFatalGatewayErrorMessage(msg);
        managerFailed = true;
        this.failReady(expectedEpoch, { reason: msg, fatal });
        const fault = this.reportFault("gateway_connect", err, fatal);
        if (!isCurrentManager()) return;
        this.invokeSafe("callback_disconnect", () =>
          this.options.onDisconnect?.(this.options.role, fault.error)
        );
        if (this.manager === manager) {
          this.manager = null;
          try {
            const destroyRes = manager.destroy({ code: 1000, reason: "connect retry" });
            if (destroyRes && typeof destroyRes.then === "function") {
              void Promise.resolve(destroyRes).then(undefined, () => {});
            }
          } catch {
            // Ignore teardown errors before retry
          }
        }
        if (!fatal && !this.stopped && expectedEpoch === this.epoch) {
          this.scheduleReconnect(expectedEpoch, () => this.connectManagedGateway(expectedEpoch));
        }
      }
    );
  }

  // ---------- Thin Test-Transport Shim (only when options.createWebSocket is injected) ----------

  private connectTestWebSocket(url: string, expectedEpoch: number): void {
    if (this.stopped || expectedEpoch !== this.epoch || !this.options.createWebSocket) return;
    if (this.readyState === "failed") {
      this.readyState = "pending";
      this.readyResult = null;
    }

    let ws: GatewayWebSocketLike;
    try {
      ws = this.options.createWebSocket(url);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const fatal = isFatalGatewayErrorMessage(msg);
      this.failReady(expectedEpoch, { reason: msg, fatal });
      const fault = this.reportFault("gateway_connect", err, fatal);
      if (this.stopped || expectedEpoch !== this.epoch) return;
      this.invokeSafe("callback_disconnect", () =>
        this.options.onDisconnect?.(this.options.role, fault.error)
      );
      if (!fatal) {
        this.scheduleReconnect(expectedEpoch, () => this.connectTestWebSocket(url, expectedEpoch));
      }
      return;
    }

    this.testWs = ws;

    ws.addEventListener("message", (ev) => {
      if (ws !== this.testWs || this.stopped || expectedEpoch !== this.epoch) return;
      let packet: { op?: number; t?: string | null; d?: unknown };
      try {
        packet = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      if (packet.op === GatewayOpcodes.Hello && ws.readyState === 1) {
        try {
          ws.send(
            JSON.stringify({
              op: GatewayOpcodes.Identify,
              d: {
                token: this.options.token,
                intents: this.getIntents(),
                properties: {
                  os: process.platform,
                  browser: "paperclip-discord-team",
                  device: "paperclip-discord-team"
                }
              }
            })
          );
        } catch (err) {
          this.reportFault("gateway_send", err);
        }
      } else if (packet.op === GatewayOpcodes.Dispatch) {
        this.dispatchGatewayEvent(packet.t ?? "", packet.d, expectedEpoch);
      }
    });

    ws.addEventListener("close", (ev) => {
      if (ws !== this.testWs || expectedEpoch !== this.epoch) return;
      const code = ev.code ?? 0;
      const reason = `Gateway closed (code=${code}${ev.reason ? `, reason=${ev.reason}` : ""})`;
      const fatal = isFatalGatewayCloseCode(code);
      if (!this.stopped && expectedEpoch === this.epoch) {
        this.failReady(expectedEpoch, { reason, fatal, closeCode: code });
      }
      if (fatal) this.reportFault("gateway_close", new Error(reason), true);
      this.invokeSafe("callback_disconnect", () =>
        this.options.onDisconnect?.(this.options.role, reason)
      );
      if (!this.stopped && !fatal && expectedEpoch === this.epoch) {
        this.scheduleReconnect(expectedEpoch, () => this.connectTestWebSocket(url, expectedEpoch));
      }
    });

    ws.addEventListener("error", (ev) => {
      if (ws !== this.testWs || this.stopped || expectedEpoch !== this.epoch) return;
      const err = ev instanceof Error ? ev : new Error("WebSocket error");
      if (this.readyState === "pending") {
        this.failReady(expectedEpoch, {
          reason: err.message,
          fatal: isFatalGatewayErrorMessage(err.message)
        });
      }
      this.reportFault("gateway_socket", err);
    });
  }

  // ---------- Shared Fault-Isolated Dispatch Router ----------

  private dispatchGatewayEvent(eventType: string, data: unknown, expectedEpoch: number): void {
    if (this.stopped || expectedEpoch !== this.epoch) return;
    const obj = (data ?? {}) as Record<string, unknown>;

    if (eventType === GatewayDispatchEvents.Ready || eventType === GatewayDispatchEvents.Resumed) {
      const event = eventType === GatewayDispatchEvents.Resumed ? "resumed" : "ready";
      this.reconnectAttempt = 0;
      this.settleReady(expectedEpoch, event);
      this.invokeSafe("callback_ready", () => this.options.onReady?.(this.options.role));
      return;
    }

    if (eventType === GatewayDispatchEvents.MessageCreate) {
      const message = normalizeWireDiscordMessage(obj);
      this.invokeSafe("callback_message", () =>
        this.options.onMessageCreate?.({
          receivedByBot: this.options.role,
          receiverHasMessageContentIntent: this.options.hasMessageContentIntent,
          message
        })
      );
      return;
    }

    if (eventType === GatewayDispatchEvents.InteractionCreate) {
      const parsed = parseWireInteraction(this.options.role, obj);
      if (parsed) {
        this.invokeSafe("callback_interaction", () =>
          this.options.onInteractionCreate?.(parsed)
        );
      }
    }
  }
}

export function parseWireInteraction(
  receivedByBot: BotRole,
  raw: Record<string, unknown>
): DiscordInteraction | null {
  const type = Number(raw.type);
  const interactionId = String(raw.id ?? "");
  const interactionToken = String(raw.token ?? "");
  const guildId = String(raw.guild_id ?? "");
  const channelId = String(raw.channel_id ?? "");
  const member = raw.member as { user?: { id?: string } } | undefined;
  const user = raw.user as { id?: string } | undefined;
  const userId = String(member?.user?.id ?? user?.id ?? "");
  const data = (raw.data ?? {}) as Record<string, unknown>;

  if (!interactionId || !userId) return null;

  if (type === InteractionType.ApplicationCommand) {
    const name = String(data.name ?? "");
    if (
      name !== "task" &&
      name !== "status" &&
      name !== "pause" &&
      name !== "resume" &&
      name !== "note"
    ) {
      return null;
    }
    const opts: Record<string, string | boolean | number | undefined> = {};
    if (Array.isArray(data.options)) {
      for (const item of data.options as Array<{ name?: string; value?: unknown }>) {
        if (typeof item?.name === "string") {
          const val = item.value;
          if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
            opts[item.name] = val;
          }
        }
      }
    }
    return {
      kind: "command",
      interactionId,
      interactionToken,
      receivedByBot,
      guildId,
      channelId,
      userId,
      commandName: name,
      options: opts
    };
  }

  if (type === InteractionType.MessageComponent) {
    const customId = String(data.custom_id ?? "");
    const message = raw.message as { id?: string } | undefined;
    if (!customId) return null;
    return {
      kind: "component",
      interactionId,
      interactionToken,
      receivedByBot,
      guildId,
      channelId,
      messageId: String(message?.id ?? ""),
      userId,
      customId
    };
  }

  return null;
}
