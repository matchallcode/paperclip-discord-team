#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getEnabledBots, loadConfig, selfCheckConfig } from "./config.js";
import { TeamCoordinator } from "./coordinator.js";
import {
  collectSecretValues,
  DEFAULT_PAPERCLIP_SLASH_COMMANDS,
  DiscordApiError,
  type DiscordBotFaultEvent,
  type DiscordBotFaultSource,
  DiscordGatewaySession,
  type DiscordGatewaySessionOptions,
  DiscordMultiBotClient,
  findDuplicateBotTokenRole,
  type GatewayReadyResult,
  type ResilientBotVerificationResult,
  sanitizeDiscordErrorText,
  verifyBotIdentitiesResilient
} from "./discord-client.js";
import { MuseGate } from "./muse-gate.js";
import { PaperclipHttpClient } from "./paperclip-client.js";
import { StateStore } from "./store.js";
import type {
  AdapterConfig,
  BotConfig,
  BotRole,
  DiscordApi,
  DiscordBotConnectionState,
  DiscordInboundMessageEvent,
  DiscordInteraction,
  ManagementBotHealth
} from "./types.js";

export type { ManagementBotHealth };

export function parseCliArgs(argv: string[]): { command: string; configPath: string } {
  const args = argv.slice(2);
  let command = "self-check";
  let configPath = process.env.PAPERCLIP_TEAM_CONFIG ?? "configs/paperclip-team.example.json";

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--config" || arg === "-c") {
      const next = args[i + 1];
      if (next) {
        configPath = next;
        i += 1;
      }
    } else if (!arg.startsWith("-")) {
      command = arg;
    }
  }

  return { command, configPath: resolve(configPath) };
}

export function collectBotTokens(
  config: AdapterConfig,
  env: Record<string, string | undefined>
): Partial<Record<BotRole, string>> {
  const tokens: Partial<Record<BotRole, string>> = {};
  for (const bot of getEnabledBots(config)) {
    const val = env[bot.tokenEnv]?.trim();
    if (val) {
      tokens[bot.role] = val;
    }
  }
  return tokens;
}

export interface BotSupervisorLogger {
  log(message: string): void;
  error(message: string): void;
}

export interface BotSupervisorCoordinator {
  recoverOnStartup(): Promise<{
    staleInFlightMoved: number;
    reconcile: unknown;
    backfilledMessages: number;
    drain: unknown;
  }>;
  handleBotReconnect(role: BotRole): Promise<unknown>;
  handleBotDisconnect(role: BotRole, reason: string): Promise<void>;
  handleInboundMessage(event: DiscordInboundMessageEvent): Promise<unknown>;
  handleInteraction(interaction: DiscordInteraction): Promise<unknown>;
  syncAllThreads(options?: { forceRescan?: boolean }): Promise<unknown>;
  reconcileDeliveryUnknown(): Promise<unknown>;
  drainOutbox(): Promise<unknown>;
  recoverPendingTaskCreations?(): Promise<unknown>;
  recoverIncompleteInboundEvents?(): Promise<unknown>;
  backfillInboundThreads?(): Promise<unknown>;
}

export interface BotSupervisorGatewaySessionLike {
  start(): void;
  stop(): void;
  waitForReady?(timeoutMs?: number): Promise<GatewayReadyResult>;
  flushCallbacks?(): Promise<void>;
}

export interface SupervisorStoreLike {
  close(): void;
  appendAuditLog?: (input: {
    action: string;
    actorType: "human" | "bot" | "system";
    actorId: string;
    issueId?: string | null;
    threadId?: string | null;
    outcome: string;
    detail?: unknown;
    nowIso?: string;
  }) => unknown;
}

export type SupervisorDiscordClient = DiscordApi & {
  verifyBotIdentitiesResilient?: DiscordMultiBotClient["verifyBotIdentitiesResilient"];
  getRestClient?: DiscordMultiBotClient["getRestClient"];
  updateBotToken?: DiscordMultiBotClient["updateBotToken"];
  addBotFaultListener?: DiscordMultiBotClient["addBotFaultListener"];
  removeBotFaultListener?: DiscordMultiBotClient["removeBotFaultListener"];
  dispose?: DiscordMultiBotClient["dispose"];
};

export interface RetryDegradedBotOptions {
  updatedToken?: string;
}

export interface RecoverManagementBotOptions {
  token?: string;
  updatedToken?: string;
}

export interface BotSupervisorOptions {
  config: AdapterConfig;
  tokens: Partial<Record<BotRole, string>>;
  discord: SupervisorDiscordClient;
  coordinator: BotSupervisorCoordinator;
  store?: SupervisorStoreLike;
  createGatewaySession?: (
    options: DiscordGatewaySessionOptions
  ) => BotSupervisorGatewaySessionLike;
  onBotFault?: (fault: DiscordBotFaultEvent) => void | Promise<void>;
  logger?: BotSupervisorLogger;
  disablePollTimer?: boolean;
  recoveryBaseDelayMs?: number;
  recoveryMaxDelayMs?: number;
  gatewayReadyTimeoutMs?: number;
  gatewayReconnectBaseDelayMs?: number;
  gatewayReconnectMaxDelayMs?: number;
}

export interface BotSupervisorStartResult {
  verification: ResilientBotVerificationResult;
  recovery: {
    staleInFlightMoved: number;
    reconcile: unknown;
    backfilledMessages: number;
    drain: unknown;
  };
  activeSessionRoles: BotRole[];
  degradedRoles: BotRole[];
}

export interface BotRecoveryOutcome {
  recovered: boolean;
  state: DiscordBotConnectionState;
  error?: string;
}

interface PendingRecoverySessionEntry {
  session: BotSupervisorGatewaySessionLike;
  generation: number;
  faultEmitted: boolean;
  fatalFault: { reason: string; source: DiscordBotFaultSource } | null;
  disconnectedReason?: string;
}

interface InFlightRecoveryEntry {
  promise: Promise<BotRecoveryOutcome>;
  token: string | undefined;
  recoveryEpoch: number;
  phase: "verifying" | "handshaking" | "reconnecting";
}

/**
 * Supervises all independent Bot identities (Paperclip + Codex + Antigravity + optional Muse):
 * - Fail-fast on Paperclip Bot failures and hard identity conflicts (duplicate token/ID or mismatch).
 * - Isolates single agent-Bot startup or runtime faults without crashing healthy bots or the process.
 * - Catches and records every async Gateway/poll/recovery callback rejection locally.
 * - Schedules independent per-bot exponential backoff recovery while preserving zero-impersonation queues.
 */
export class BotSupervisor {
  private readonly options: BotSupervisorOptions;
  private readonly tokens: Partial<Record<BotRole, string>>;
  private readonly retiredSecrets = new Set<string>();
  private readonly logger: BotSupervisorLogger;
  private readonly gatewayReadyTimeoutMs: number;
  private readonly sessions = new Map<BotRole, BotSupervisorGatewaySessionLike>();
  private readonly sessionGeneration = new Map<BotRole, number>();
  private readonly pendingRecoverySessions = new Map<BotRole, PendingRecoverySessionEntry>();
  private readonly inFlightRecoveries = new Map<BotRole, InFlightRecoveryEntry>();
  private readonly fallbackWaiterCancelers = new Map<BotSupervisorGatewaySessionLike, () => void>();
  private readonly recoveryEpoch = new Map<BotRole, number>();
  private readonly recoveryTimers = new Map<BotRole, ReturnType<typeof setTimeout>>();
  private readonly recoveryAttempts = new Map<BotRole, number>();
  private readonly faults: DiscordBotFaultEvent[] = [];
  private readonly pendingWork = new Set<Promise<void>>();
  private managementHealth: ManagementBotHealth = {
    status: "offline",
    degraded: false,
    authFailed: false,
    lastError: null,
    reconnectSuppressed: false,
    updatedAt: null
  };
  private discordFaultListener: ((fault: DiscordBotFaultEvent) => void) | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollBusy = false;
  private started = false;
  private stopped = false;

  constructor(options: BotSupervisorOptions) {
    this.options = options;
    this.tokens = { ...options.tokens };
    this.logger = options.logger ?? console;
    this.gatewayReadyTimeoutMs = options.gatewayReadyTimeoutMs ?? 15_000;
  }

  private knownSecrets(extraSecrets: readonly string[] = []): string[] {
    return collectSecretValues(this.tokens, this.retiredSecrets, extraSecrets);
  }

  private setManagementHealth(
    next: Omit<ManagementBotHealth, "updatedAt">,
    updatedAt = new Date().toISOString()
  ): ManagementBotHealth {
    this.managementHealth = { ...next, updatedAt };
    return this.managementHealth;
  }

  private setDiscordBotState(
    role: BotRole,
    state: DiscordBotConnectionState,
    error?: string,
    options?: { authFailed?: boolean }
  ): void {
    const setter = this.options.discord.setBotConnectionState as (
      r: BotRole,
      s: DiscordBotConnectionState,
      e?: string,
      opts?: { authFailed?: boolean }
    ) => void;
    setter.call(this.options.discord, role, state, error, options);
  }

  private appendAuditSafely(
    action: string,
    actorId: string,
    outcome: string,
    detail: Record<string, unknown>,
    nowIso: string
  ): void {
    if (typeof this.options.store?.appendAuditLog !== "function") return;
    try {
      this.options.store.appendAuditLog({
        action,
        actorType: "bot",
        actorId,
        outcome,
        detail,
        nowIso
      });
    } catch {
      // Never allow audit persistence errors to break runtime fault isolation
    }
  }

  private clearRecoveryTimer(role: BotRole): void {
    const existing = this.recoveryTimers.get(role);
    if (existing) {
      clearTimeout(existing);
      this.recoveryTimers.delete(role);
    }
  }

  private isStaleGeneration(role: BotRole, expectedGeneration?: number): boolean {
    return (
      expectedGeneration !== undefined &&
      (this.sessionGeneration.get(role) ?? 0) !== expectedGeneration
    );
  }

  private isAwaitingRecoveryHandshake(role: BotRole): boolean {
    if (this.pendingRecoverySessions.has(role)) return true;
    const phase = this.inFlightRecoveries.get(role)?.phase;
    return phase === "verifying" || phase === "handshaking";
  }

  private stopSessionQuietly(role: BotRole, expectedGeneration?: number): void {
    if (this.isStaleGeneration(role, expectedGeneration)) return;
    const existingSession = this.sessions.get(role);
    if (!existingSession) return;
    this.sessions.delete(role);
    if (this.pendingRecoverySessions.get(role)?.session === existingSession) {
      this.pendingRecoverySessions.delete(role);
    }
    const cancelFallback = this.fallbackWaiterCancelers.get(existingSession);
    if (cancelFallback) {
      this.fallbackWaiterCancelers.delete(existingSession);
      cancelFallback();
    }
    try {
      existingSession.stop();
    } catch {
      // Ignore stop error on already-failed session
    }
  }

  private recordManagementEvent(
    event: "management_bot_degraded" | "management_bot_auth_failed" | "management_bot_recovered",
    level: "log" | "error",
    health: ManagementBotHealth,
    extra: Record<string, unknown> = {}
  ): void {
    const nowIso = health.updatedAt ?? new Date().toISOString();
    try {
      this.logger[level](
        JSON.stringify({
          event,
          role: "paperclip",
          status: health.status,
          degraded: health.degraded,
          authFailed: health.authFailed,
          reconnectSuppressed: health.reconnectSuppressed,
          ...(health.lastError ? { error: health.lastError } : {}),
          ...extra,
          timestamp: nowIso
        })
      );
    } catch {
      // Never allow logger errors to escape fault isolation or recovery
    }
    this.appendAuditSafely(
      event,
      "paperclip",
      health.status,
      {
        status: health.status,
        degraded: health.degraded,
        authFailed: health.authFailed,
        reconnectSuppressed: health.reconnectSuppressed,
        ...(health.lastError ? { reason: health.lastError } : {}),
        ...extra
      },
      nowIso
    );
  }

  private recordManagementRecovered(nowIso: string, tokenRotated: boolean): void {
    this.recordManagementEvent(
      "management_bot_recovered",
      "log",
      { ...this.managementHealth, updatedAt: nowIso },
      { tokenRotated }
    );
  }

  private recordAgentBotRecovered(
    role: BotRole,
    nowIso: string,
    readyEvent: "ready" | "resumed",
    tokenRotated: boolean
  ): void {
    try {
      this.logger.log(
        JSON.stringify({
          event: "agent_bot_recovered",
          role,
          status: "online",
          readyEvent,
          tokenRotated,
          timestamp: nowIso
        })
      );
    } catch {
      // Never allow logger errors to escape recovery
    }
    this.appendAuditSafely(
      "agent_bot_recovered",
      role,
      "online",
      { status: "online", readyEvent, tokenRotated },
      nowIso
    );
  }

  private emitFault(fault: DiscordBotFaultEvent): void {
    const sanitized: DiscordBotFaultEvent = {
      ...fault,
      error: sanitizeDiscordErrorText(fault.error, this.knownSecrets())
    };
    this.faults.push(sanitized);
    try {
      this.logger.error(
        JSON.stringify({
          event: "bot_fault_isolated",
          role: sanitized.role,
          source: sanitized.source,
          fatal: Boolean(sanitized.fatal),
          error: sanitized.error,
          timestamp: sanitized.timestamp
        })
      );
    } catch {
      // Never allow logger errors to escape fault isolation
    }

    if (this.options.onBotFault) {
      try {
        const res = this.options.onBotFault(sanitized);
        if (res && typeof (res as Promise<void>).then === "function") {
          void (res as Promise<void>).then(undefined, () => {});
        }
      } catch {
        // Never allow fault callback errors to escape fault isolation
      }
    }
  }

  private async runIsolated(
    role: BotRole,
    source: DiscordBotFaultEvent["source"],
    fn: () => Promise<void> | void
  ): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (err) {
      this.emitFault({
        role,
        source,
        error: err instanceof Error ? err.message : String(err),
        timestamp: new Date().toISOString()
      });
      return false;
    }
  }

  private trackAsync(promise: Promise<void>): void {
    const tracked = promise
      .catch(() => {})
      .finally(() => {
        this.pendingWork.delete(tracked);
      });
    this.pendingWork.add(tracked);
  }

  private async notifyDegradedBot(
    role: BotRole,
    state: "disconnected" | "attention",
    reason: string,
    options?: { authFailed?: boolean; expectedGeneration?: number }
  ): Promise<void> {
    if (this.stopped || this.isStaleGeneration(role, options?.expectedGeneration)) return;
    const safeReason = sanitizeDiscordErrorText(reason, this.knownSecrets());
    await this.runIsolated(role, "callback_disconnect", async () => {
      await this.options.coordinator.handleBotDisconnect(role, safeReason);
    });
    if (this.stopped || this.isStaleGeneration(role, options?.expectedGeneration)) return;
    // Preserve "attention"/authFailed status (e.g. 401/revoked token) after handleBotDisconnect logs & alerts Discord
    this.setDiscordBotState(role, state, safeReason, { authFailed: options?.authFailed });
  }

  private scheduleBotRecovery(role: BotRole, forceReschedule = false): void {
    if (this.stopped) return;
    // Strictly suppress automatic reconnect on Paperclip management bot while credentials/intents are invalid
    if (
      role === "paperclip" &&
      (this.managementHealth.authFailed || this.managementHealth.reconnectSuppressed)
    ) {
      return;
    }
    if (!forceReschedule && this.recoveryTimers.has(role)) return;
    this.clearRecoveryTimer(role);

    const attempt = (this.recoveryAttempts.get(role) ?? 0) + 1;
    this.recoveryAttempts.set(role, attempt);
    const baseMs = this.options.recoveryBaseDelayMs ?? 2000;
    const maxMs = this.options.recoveryMaxDelayMs ?? 60000;
    const delayMs = Math.min(maxMs, baseMs * Math.pow(2, Math.min(attempt - 1, 5)));

    const timer = setTimeout(() => {
      this.recoveryTimers.delete(role);
      if (this.stopped) return;
      if (
        role === "paperclip" &&
        (this.managementHealth.authFailed || this.managementHealth.reconnectSuppressed)
      ) {
        return;
      }
      this.trackAsync(this.retryDegradedBot(role).then(() => undefined));
    }, delayMs);
    timer.unref?.();
    this.recoveryTimers.set(role, timer);
  }

  private degradeManagementBotTransient(
    reason: string,
    source: DiscordBotFaultSource,
    alreadyEmittedFault: boolean
  ): void {
    if (this.stopped || this.managementHealth.authFailed || this.managementHealth.reconnectSuppressed) {
      return;
    }
    const safeReason = sanitizeDiscordErrorText(reason, this.knownSecrets());
    const nowIso = new Date().toISOString();
    const newlyDegraded =
      !this.managementHealth.degraded || this.managementHealth.status !== "disconnected";

    this.setDiscordBotState("paperclip", "disconnected", safeReason, { authFailed: false });
    this.setManagementHealth(
      {
        status: "disconnected",
        degraded: true,
        authFailed: false,
        lastError: safeReason,
        reconnectSuppressed: false
      },
      nowIso
    );

    if (newlyDegraded) {
      if (!alreadyEmittedFault) {
        this.emitFault({
          role: "paperclip",
          source,
          error: safeReason,
          fatal: false,
          timestamp: nowIso
        });
      }
      this.recordManagementEvent("management_bot_degraded", "error", this.managementHealth, {
        guidance:
          "Paperclip management bot disconnected transiently; healthy agent bots keep running while bounded exponential backoff reconnect is scheduled."
      });
    }
    this.scheduleBotRecovery("paperclip");
  }

  private isolateFailedManagementBot(
    reason: string,
    source: DiscordBotFaultSource,
    alreadyEmittedFault: boolean,
    expectedGeneration?: number
  ): void {
    if (this.stopped || this.isStaleGeneration("paperclip", expectedGeneration)) return;
    const currentGen = this.sessionGeneration.get("paperclip") ?? 0;
    const safeReason = sanitizeDiscordErrorText(reason, this.knownSecrets());
    const nowIso = new Date().toISOString();
    const newlyAuthFailed =
      !this.managementHealth.authFailed || this.managementHealth.status !== "attention";

    const pending = this.pendingRecoverySessions.get("paperclip");
    if (pending && (expectedGeneration === undefined || pending.generation === expectedGeneration)) {
      pending.fatalFault = { reason: safeReason, source };
      pending.faultEmitted = true;
    }

    // Strictly cancel any pending auto-reconnect timer and stop the broken Gateway session
    this.clearRecoveryTimer("paperclip");
    this.stopSessionQuietly("paperclip");
    this.setDiscordBotState("paperclip", "attention", safeReason, { authFailed: true });
    this.setManagementHealth(
      {
        status: "attention",
        degraded: true,
        authFailed: true,
        lastError: safeReason,
        reconnectSuppressed: true
      },
      nowIso
    );

    if (newlyAuthFailed) {
      if (!alreadyEmittedFault) {
        this.emitFault({
          role: "paperclip",
          source,
          error: safeReason,
          fatal: true,
          timestamp: nowIso
        });
      }
      this.recordManagementEvent("management_bot_auth_failed", "error", this.managementHealth, {
        guidance:
          "Paperclip management bot authentication/intents failed. Auto-reconnect is suppressed while healthy agent bots continue running. Restore valid credentials/intents and call recoverManagementBot() or retryDegradedBot('paperclip', { updatedToken })."
      });
      this.trackAsync(
        this.notifyDegradedBot("paperclip", "attention", safeReason, {
          authFailed: true,
          expectedGeneration: currentGen
        })
      );
    }
  }

  private isolateFailedAgentSession(
    role: BotRole,
    state: "disconnected" | "attention",
    reason: string,
    source: DiscordBotFaultSource = "gateway_close",
    expectedGeneration?: number
  ): void {
    if (role === "paperclip" || this.stopped || this.isStaleGeneration(role, expectedGeneration)) {
      return;
    }
    const currentGen = this.sessionGeneration.get(role) ?? 0;
    const safeReason = sanitizeDiscordErrorText(reason, this.knownSecrets());
    const pending = this.pendingRecoverySessions.get(role);
    if (pending && (expectedGeneration === undefined || pending.generation === expectedGeneration)) {
      if (state === "attention") {
        pending.fatalFault = { reason: safeReason, source };
      }
      pending.faultEmitted = true;
    }
    this.stopSessionQuietly(role);
    const alreadyScheduled = this.recoveryTimers.has(role);
    this.setDiscordBotState(role, state, safeReason, { authFailed: state === "attention" });
    if (!pending && !alreadyScheduled) {
      this.trackAsync(
        this.notifyDegradedBot(role, state, safeReason, {
          authFailed: state === "attention",
          expectedGeneration: currentGen
        })
      );
      this.scheduleBotRecovery(role);
    }
  }

  private createAndStartBotSession(
    bot: BotConfig,
    options: { isStartup?: boolean; awaitRecoveryReady?: boolean } = {}
  ): {
    session: BotSupervisorGatewaySessionLike;
    generation: number;
    pendingEntry?: PendingRecoverySessionEntry;
    waitForReady: (timeoutMs: number) => Promise<GatewayReadyResult>;
  } | null {
    const isStartup = options.isStartup !== false;
    const awaitRecoveryReady = options.awaitRecoveryReady === true;
    const token = this.tokens[bot.role]?.trim();
    if (!token) {
      if (bot.role === "paperclip") {
        const err = new DiscordApiError({
          message: `Missing Discord Bot token for role "paperclip"`,
          kind: "bot_unavailable",
          botRole: "paperclip"
        });
        if (isStartup) {
          throw err;
        }
        this.isolateFailedManagementBot(err.message, "gateway_connect", false);
        return null;
      }
      this.setDiscordBotState(
        bot.role,
        "attention",
        `Missing Discord Bot token for role "${bot.role}"`,
        { authFailed: true }
      );
      return null;
    }

    const existing = this.sessions.get(bot.role);
    if (existing) {
      return {
        session: existing,
        generation: this.sessionGeneration.get(bot.role) ?? 0,
        pendingEntry: this.pendingRecoverySessions.get(bot.role),
        waitForReady: (timeoutMs) =>
          typeof existing.waitForReady === "function"
            ? existing.waitForReady(timeoutMs)
            : Promise.resolve({ ok: true, event: "ready" })
      };
    }

    let restClient: ReturnType<DiscordMultiBotClient["getRestClient"]> | undefined;
    if (typeof this.options.discord.getRestClient === "function") {
      try {
        restClient = this.options.discord.getRestClient(bot.role);
      } catch {
        restClient = undefined;
      }
    }

    const sessionGen = (this.sessionGeneration.get(bot.role) ?? 0) + 1;
    this.sessionGeneration.set(bot.role, sessionGen);

    let createdSession: BotSupervisorGatewaySessionLike | null = null;
    let suppressInitialRecoveryOnReady = awaitRecoveryReady;
    const isActiveSession = (): boolean =>
      !this.stopped &&
      createdSession !== null &&
      this.sessions.get(bot.role) === createdSession &&
      this.sessionGeneration.get(bot.role) === sessionGen;
    const getPendingRecoveryEntry = (): PendingRecoverySessionEntry | undefined => {
      const pending = this.pendingRecoverySessions.get(bot.role);
      return pending &&
        createdSession !== null &&
        pending.session === createdSession &&
        pending.generation === sessionGen
        ? pending
        : undefined;
    };

    // Fallback readiness latch for custom test stubs lacking session.waitForReady()
    let fallbackSettled: GatewayReadyResult | null = null;
    let fallbackResolve: ((result: GatewayReadyResult) => void) | null = null;
    const settleFallbackReady = (result: GatewayReadyResult): void => {
      if (fallbackSettled) return;
      fallbackSettled = result;
      const resolveFn = fallbackResolve;
      fallbackResolve = null;
      resolveFn?.(result);
    };

    const sessionOptions: DiscordGatewaySessionOptions = {
      role: bot.role,
      token,
      hasMessageContentIntent: Boolean(bot.hasMessageContentIntent),
      rest: restClient,
      reconnectBaseDelayMs: this.options.gatewayReconnectBaseDelayMs,
      reconnectMaxDelayMs: this.options.gatewayReconnectMaxDelayMs,
      onReady: async (role) => {
        if (!isActiveSession()) return;
        settleFallbackReady({ ok: true, event: "ready" });
        // While retryDegradedBot awaits READY/RESUMED on this session, it owns the single
        // state transition, coordinator.handleBotReconnect call, and recovered log.
        if (getPendingRecoveryEntry() || suppressInitialRecoveryOnReady) {
          suppressInitialRecoveryOnReady = false;
          return;
        }

        if (role === "paperclip") {
          const wasDegraded =
            this.managementHealth.degraded ||
            this.managementHealth.authFailed ||
            this.managementHealth.status !== "online";
          this.clearRecoveryTimer("paperclip");
          this.recoveryAttempts.delete("paperclip");
          const nowIso = new Date().toISOString();
          this.setDiscordBotState("paperclip", "online", undefined, { authFailed: false });
          this.setManagementHealth(
            {
              status: "online",
              degraded: false,
              authFailed: false,
              lastError: null,
              reconnectSuppressed: false
            },
            nowIso
          );
          await this.runIsolated(role, "callback_ready", async () => {
            await this.options.coordinator.handleBotReconnect(role);
          });
          if (
            wasDegraded &&
            !this.stopped &&
            isActiveSession() &&
            !this.managementHealth.degraded &&
            !this.managementHealth.authFailed
          ) {
            this.recordManagementRecovered(nowIso, false);
          }
          return;
        }
        this.clearRecoveryTimer(role);
        this.recoveryAttempts.delete(role);
        this.setDiscordBotState(role, "online", undefined, { authFailed: false });
        await this.runIsolated(role, "callback_ready", async () => {
          await this.options.coordinator.handleBotReconnect(role);
        });
      },
      onDisconnect: async (role, reason) => {
        if (!isActiveSession()) return;
        suppressInitialRecoveryOnReady = false;
        const safeReason = sanitizeDiscordErrorText(reason, this.knownSecrets());
        settleFallbackReady({ ok: false, reason: safeReason, fatal: false });
        const pending = getPendingRecoveryEntry();
        if (pending) {
          // READY may have already resolved its promise. A close before the awaiting
          // recovery resumes must invalidate that result even for a transient disconnect.
          pending.disconnectedReason = safeReason;
          return;
        }

        if (role === "paperclip") {
          if (this.managementHealth.authFailed || this.managementHealth.reconnectSuppressed) {
            return;
          }
          this.degradeManagementBotTransient(safeReason, "gateway_close", false);
          await this.runIsolated(role, "callback_disconnect", async () => {
            await this.options.coordinator.handleBotDisconnect(role, safeReason);
          });
          return;
        }
        await this.runIsolated(role, "callback_disconnect", async () => {
          await this.options.coordinator.handleBotDisconnect(role, safeReason);
        });
      },
      onMessageCreate: async (ev) => {
        if (!isActiveSession()) return;
        await this.runIsolated(bot.role, "callback_message", async () => {
          await this.options.coordinator.handleInboundMessage(ev);
          await this.options.coordinator.drainOutbox();
        });
      },
      onInteractionCreate: async (ix) => {
        if (!isActiveSession()) return;
        await this.runIsolated(bot.role, "callback_interaction", async () => {
          await this.options.coordinator.handleInteraction(ix);
        });
      },
      onBotError: (fault) => {
        if (!isActiveSession()) return;
        this.emitFault(fault);
        const pending = getPendingRecoveryEntry();
        if (pending) {
          pending.faultEmitted = true;
        }
        if (
          fault.fatal ||
          fault.source === "gateway_connect" ||
          fault.source === "gateway_error" ||
          fault.source === "gateway_socket" ||
          fault.source === "gateway_close"
        ) {
          settleFallbackReady({
            ok: false,
            reason: sanitizeDiscordErrorText(fault.error, this.knownSecrets()),
            fatal: Boolean(fault.fatal)
          });
        }
        if (fault.fatal) {
          if (bot.role === "paperclip") {
            this.isolateFailedManagementBot(fault.error, fault.source, true, sessionGen);
          } else {
            this.isolateFailedAgentSession(bot.role, "attention", fault.error, fault.source, sessionGen);
          }
        } else if (
          !pending &&
          bot.role === "paperclip" &&
          (fault.source === "gateway_connect" || fault.source === "gateway_error")
        ) {
          this.degradeManagementBotTransient(fault.error, fault.source, true);
        }
      }
    };

    try {
      const session = this.options.createGatewaySession
        ? this.options.createGatewaySession(sessionOptions)
        : new DiscordGatewaySession(sessionOptions);
      createdSession = session;
      this.sessions.set(bot.role, session);
      let pendingEntry: PendingRecoverySessionEntry | undefined;
      if (awaitRecoveryReady) {
        pendingEntry = {
          session,
          generation: sessionGen,
          faultEmitted: false,
          fatalFault: null
        };
        this.pendingRecoverySessions.set(bot.role, pendingEntry);
      }
      session.start();

      const waitForReady = (timeoutMs: number): Promise<GatewayReadyResult> => {
        if (typeof session.waitForReady === "function") {
          return session.waitForReady(timeoutMs);
        }
        if (fallbackSettled) {
          return Promise.resolve({ ...fallbackSettled });
        }
        return new Promise<GatewayReadyResult>((resolveWait) => {
          let timer: ReturnType<typeof setTimeout> | null = null;
          const finish = (result: GatewayReadyResult): void => {
            if (timer) {
              clearTimeout(timer);
              timer = null;
            }
            this.fallbackWaiterCancelers.delete(session);
            resolveWait(result);
          };
          fallbackResolve = finish;
          this.fallbackWaiterCancelers.set(session, () => {
            settleFallbackReady({ ok: false, reason: "stopped", fatal: false });
          });
          if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
            timer = setTimeout(() => {
              timer = null;
              if (fallbackResolve === finish) {
                settleFallbackReady({ ok: false, reason: "gateway_ready_timeout", fatal: false });
                try {
                  session.stop();
                } catch {
                  // Ignore stop error on timeout
                }
              }
            }, timeoutMs);
            timer.unref?.();
          }
        });
      };

      return { session, generation: sessionGen, pendingEntry, waitForReady };
    } catch (err) {
      if (this.sessions.get(bot.role) === createdSession) {
        this.sessions.delete(bot.role);
      }
      if (awaitRecoveryReady && this.pendingRecoverySessions.get(bot.role)?.session === createdSession) {
        this.pendingRecoverySessions.delete(bot.role);
      }
      if (bot.role === "paperclip" && isStartup) {
        throw err;
      }
      const message = sanitizeDiscordErrorText(
        err instanceof Error ? err.message : String(err),
        this.knownSecrets()
      );
      if (awaitRecoveryReady) {
        this.emitFault({
          role: bot.role,
          source: "gateway_connect",
          error: message,
          fatal: false,
          timestamp: new Date().toISOString()
        });
        return null;
      }
      if (bot.role === "paperclip") {
        this.degradeManagementBotTransient(message, "gateway_connect", false);
        return null;
      }
      this.emitFault({
        role: bot.role,
        source: "gateway_connect",
        error: message,
        timestamp: new Date().toISOString()
      });
      this.setDiscordBotState(bot.role, "disconnected", message, { authFailed: false });
      this.trackAsync(
        this.notifyDegradedBot(bot.role, "disconnected", message, {
          expectedGeneration: sessionGen
        })
      );
      this.scheduleBotRecovery(bot.role);
      return null;
    }
  }

  async start(): Promise<BotSupervisorStartResult> {
    this.stopped = false;
    this.started = false;

    // 1. Resilient identity verification:
    //    - Hard fatal (throws): duplicate tokens/IDs, identity mismatch, or Paperclip Bot failure.
    //    - Isolated: single agent Bot (codex/antigravity/muse) transient 5xx/429/network or 401 failure.
    const verification = await verifyBotIdentitiesResilient(
      this.options.discord,
      this.options.config,
      this.tokens,
      { onBotFault: (fault) => this.emitFault(fault) }
    );

    // 2. Register slash commands ONLY under Paperclip Bot
    await this.options.discord.registerGuildCommands(this.options.config.discord.guildId, [
      ...DEFAULT_PAPERCLIP_SLASH_COMMANDS
    ]);

    // 3. Startup recovery (in_flight -> delivery_unknown reconciliation + inbound backfill + outbox drain)
    const recovery = await this.options.coordinator.recoverOnStartup();
    this.logger.log(
      JSON.stringify({
        event: "startup_recovery_complete",
        staleInFlightMoved: recovery.staleInFlightMoved,
        backfilledMessages: recovery.backfilledMessages,
        reconcile: recovery.reconcile,
        drain: recovery.drain,
        healthyBots: verification.healthyRoles,
        degradedBots: verification.degradedRoles
      })
    );

    // 4. Emit Paperclip alerts & schedule per-bot exponential backoff recovery for degraded agent bots
    for (const role of verification.degradedRoles) {
      const failure = verification.degraded[role];
      if (!failure) continue;
      await this.notifyDegradedBot(role, failure.state, failure.error, {
        authFailed: failure.state === "attention",
        expectedGeneration: this.sessionGeneration.get(role) ?? 0
      });
      if (failure.retryable) {
        this.scheduleBotRecovery(role);
      }
    }

    // 5. Open independent Gateway sessions for all healthy bots (strict startup for Paperclip)
    const degradedSet = new Set<BotRole>(verification.degradedRoles);
    const activeSessionRoles: BotRole[] = [];
    for (const bot of getEnabledBots(this.options.config)) {
      if (degradedSet.has(bot.role)) continue;
      if (this.createAndStartBotSession(bot, { isStartup: true })) {
        activeSessionRoles.push(bot.role);
      }
    }

    this.started = true;
    if (
      this.sessions.has("paperclip") &&
      !this.managementHealth.degraded &&
      !this.managementHealth.authFailed
    ) {
      this.setManagementHealth({
        status: "online",
        degraded: false,
        authFailed: false,
        lastError: null,
        reconnectSuppressed: false
      });
    }

    // Subscribe to runtime REST auth faults (e.g. HTTP 401 on Paperclip or agent bots) after strict startup succeeds
    if (typeof this.options.discord.addBotFaultListener === "function") {
      this.discordFaultListener = (fault) => {
        if (this.stopped) return;
        if (fault.source !== "rest_auth" || !fault.fatal) return;
        if (this.inFlightRecoveries.get(fault.role)?.phase === "verifying") return;
        this.emitFault(fault);
        if (fault.role === "paperclip") {
          this.isolateFailedManagementBot(fault.error, fault.source, true);
        } else {
          this.isolateFailedAgentSession(fault.role, "attention", fault.error, fault.source);
        }
      };
      this.options.discord.addBotFaultListener(this.discordFaultListener);
    }

    // 6. Periodic poll + outbox drain timer (fault-isolated per step)
    if (!this.options.disablePollTimer) {
      this.pollTimer = setInterval(() => {
        this.trackAsync(this.runPollTick());
      }, this.options.config.reliability.pollIntervalMs);
      this.pollTimer.unref?.();
    }

    return {
      verification,
      recovery,
      activeSessionRoles,
      degradedRoles: [...verification.degradedRoles]
    };
  }

  /**
   * Controlled management-bot recovery helper: optionally updates Paperclip's runtime token
   * (still enforcing duplicate-token & live /users/@me + /oauth2/applications/@me verification),
   * restarts its Gateway session, backfills missed threads, and drains queued outbox items.
   */
  async recoverManagementBot(
    options: RecoverManagementBotOptions = {}
  ): Promise<BotRecoveryOutcome> {
    return this.retryDegradedBot("paperclip", {
      updatedToken: options.token ?? options.updatedToken
    });
  }

  private applyUpdatedRecoveryToken(role: BotRole, rawToken: string): BotRecoveryOutcome | null {
    const trimmedToken = rawToken.trim();
    const secrets = this.knownSecrets(trimmedToken ? [trimmedToken] : []);
    const rejectToken = (rawError: string): BotRecoveryOutcome => {
      const safeError = sanitizeDiscordErrorText(rawError, secrets);
      if (role === "paperclip") {
        this.isolateFailedManagementBot(safeError, "recovery_verify", false);
      } else {
        this.setDiscordBotState(role, "attention", safeError, { authFailed: true });
        this.emitFault({
          role,
          source: "recovery_verify",
          error: safeError,
          fatal: true,
          timestamp: new Date().toISOString()
        });
      }
      return { recovered: false, state: "attention", error: safeError };
    };

    if (!trimmedToken) {
      return rejectToken(`Cannot recover bot "${role}" with an empty Discord Bot token`);
    }
    const duplicateRole = findDuplicateBotTokenRole(
      this.options.config,
      this.tokens,
      role,
      trimmedToken
    );
    if (duplicateRole) {
      return rejectToken(
        `Duplicate Discord bot token shared by ${duplicateRole} and ${role} (shared credentials forbidden)`
      );
    }
    try {
      this.options.discord.updateBotToken?.(role, trimmedToken);
    } catch (err) {
      return rejectToken(err instanceof Error ? err.message : String(err));
    }

    const prevToken = this.tokens[role]?.trim();
    if (prevToken && prevToken !== trimmedToken) {
      this.retiredSecrets.add(prevToken);
    }
    this.tokens[role] = trimmedToken;
    return null;
  }

  private finishFailedRecovery(
    role: BotRole,
    reason: string,
    options: {
      attention: boolean;
      fatal: boolean;
      source: DiscordBotFaultSource;
      alreadyEmittedFault?: boolean;
      suppressPaperclip?: boolean;
      skipAgentSchedule?: boolean;
      forceReschedule?: boolean;
    }
  ): BotRecoveryOutcome {
    const safeReason = sanitizeDiscordErrorText(reason, this.knownSecrets());
    if (!options.alreadyEmittedFault) {
      this.emitFault({
        role,
        source: options.source,
        error: safeReason,
        fatal: options.fatal,
        timestamp: new Date().toISOString()
      });
    }
    if (role === "paperclip") {
      if (options.attention || options.fatal) {
        this.isolateFailedManagementBot(safeReason, options.source, true);
        return { recovered: false, state: "attention", error: safeReason };
      }
      const suppress = Boolean(options.suppressPaperclip);
      const state: "disconnected" | "attention" = suppress ? "attention" : "disconnected";
      this.setDiscordBotState("paperclip", state, safeReason, { authFailed: suppress });
      this.setManagementHealth({
        status: state,
        degraded: true,
        authFailed: suppress,
        lastError: safeReason,
        reconnectSuppressed: suppress
      });
      if (!suppress) this.scheduleBotRecovery("paperclip", true);
      return { recovered: false, state, error: safeReason };
    }

    const state: "disconnected" | "attention" = options.attention ? "attention" : "disconnected";
    this.setDiscordBotState(role, state, safeReason, { authFailed: options.attention });
    if (!options.skipAgentSchedule && (options.forceReschedule || !this.recoveryTimers.has(role))) {
      this.scheduleBotRecovery(role, Boolean(options.forceReschedule));
    }
    return { recovered: false, state, error: safeReason };
  }

  /**
   * Attempts per-bot verification & Gateway recovery for a degraded bot (agent bots OR Paperclip management bot).
   * Safe to call directly in tests or triggered by bounded exponential backoff timers.
   * Concurrent calls without a distinct updatedToken coalesce onto the in-flight recovery.
   */
  async retryDegradedBot(
    role: BotRole,
    options: RetryDegradedBotOptions = {}
  ): Promise<BotRecoveryOutcome> {
    if (this.stopped) {
      return { recovered: false, state: this.options.discord.getBotStatus(role).state };
    }

    const bot = this.options.config.bots[role];
    if (!bot) {
      return { recovered: false, state: "offline", error: `Bot "${role}" is not configured` };
    }

    const requestedToken =
      options.updatedToken !== undefined ? options.updatedToken.trim() : undefined;
    const existingInFlight = this.inFlightRecoveries.get(role);
    if (existingInFlight) {
      const sameTokenIntent =
        options.updatedToken === undefined ||
        (requestedToken !== "" && requestedToken === existingInFlight.token);
      if (sameTokenIntent) {
        return existingInFlight.promise;
      }
    }

    const myRecoveryEpoch = (this.recoveryEpoch.get(role) ?? 0) + 1;
    this.recoveryEpoch.set(role, myRecoveryEpoch);
    if (existingInFlight) {
      this.stopSessionQuietly(role);
    }

    const entry: InFlightRecoveryEntry = {
      promise: null as unknown as Promise<BotRecoveryOutcome>,
      token: requestedToken ?? this.tokens[role]?.trim(),
      recoveryEpoch: myRecoveryEpoch,
      phase: "verifying"
    };
    const promise = this.executeBotRecovery(role, bot, options, entry).finally(() => {
      if (this.inFlightRecoveries.get(role) === entry) {
        this.inFlightRecoveries.delete(role);
      }
    });
    entry.promise = promise;
    this.inFlightRecoveries.set(role, entry);
    return promise;
  }

  private async executeBotRecovery(
    role: BotRole,
    bot: BotConfig,
    options: RetryDegradedBotOptions,
    inFlightEntry: InFlightRecoveryEntry
  ): Promise<BotRecoveryOutcome> {
    const myRecoveryEpoch = inFlightEntry.recoveryEpoch;
    const isSuperseded = (): boolean =>
      this.stopped || this.recoveryEpoch.get(role) !== myRecoveryEpoch;
    const supersededOutcome = (): BotRecoveryOutcome => ({
      recovered: false,
      state: this.options.discord.getBotStatus(role).state,
      ...(this.stopped ? {} : { error: "superseded_by_newer_recovery" })
    });
    const prevStatus = this.options.discord.getBotStatus(role);
    const wasPaperclipAuthFailed =
      role === "paperclip" &&
      (this.managementHealth.authFailed || this.managementHealth.reconnectSuppressed);
    const prevError =
      role === "paperclip"
        ? (this.managementHealth.lastError ?? prevStatus.lastError)
        : prevStatus.lastError;
    this.clearRecoveryTimer(role);

    if (options.updatedToken !== undefined) {
      const tokenFailure = this.applyUpdatedRecoveryToken(role, options.updatedToken);
      if (tokenFailure) return tokenFailure;
    }

    try {
      await this.options.discord.verifyBotIdentity(role);
    } catch (err) {
      if (isSuperseded()) return supersededOutcome();
      const isIdentityMismatch = err instanceof DiscordApiError && err.kind === "identity_mismatch";
      const isAttention =
        isIdentityMismatch ||
        (err instanceof DiscordApiError &&
          (err.status === 401 ||
            err.status === 403 ||
            err.kind === "bot_unavailable" ||
            err.kind === "permanent"));
      return this.finishFailedRecovery(role, err instanceof Error ? err.message : String(err), {
        attention: isAttention,
        fatal: role === "paperclip" ? isAttention : isIdentityMismatch,
        source: "recovery_verify",
        suppressPaperclip: wasPaperclipAuthFailed,
        skipAgentSchedule: isIdentityMismatch,
        forceReschedule: true
      });
    }

    if (isSuperseded()) return supersededOutcome();

    // REST verification passed, but DO NOT mark "online", run handleBotReconnect,
    // or log recovery until the new Gateway session confirms READY or RESUMED.
    inFlightEntry.phase = "handshaking";
    const pendingAuthFailed =
      role === "paperclip" ? wasPaperclipAuthFailed : prevStatus.state === "attention";
    const pendingState: "disconnected" | "attention" = pendingAuthFailed
      ? "attention"
      : "disconnected";
    this.setDiscordBotState(role, pendingState, prevError ?? undefined, {
      authFailed: pendingAuthFailed
    });
    if (role === "paperclip") {
      this.setManagementHealth({
        status: pendingState,
        degraded: true,
        authFailed: wasPaperclipAuthFailed,
        lastError: prevError ?? null,
        reconnectSuppressed: wasPaperclipAuthFailed
      });
    }

    this.stopSessionQuietly(role);
    const started = this.createAndStartBotSession(bot, {
      isStartup: false,
      awaitRecoveryReady: true
    });
    if (!started) {
      if (role === "paperclip" && this.managementHealth.authFailed) {
        return {
          recovered: false,
          state: "attention",
          error: this.managementHealth.lastError ?? undefined
        };
      }
      const st = this.options.discord.getBotStatus(role);
      const reason =
        (role === "paperclip" ? this.managementHealth.lastError : st.lastError) ??
        "gateway_session_start_failed";
      return this.finishFailedRecovery(role, reason, {
        attention: role !== "paperclip" && st.state === "attention",
        fatal: false,
        source: "gateway_connect",
        alreadyEmittedFault: true,
        forceReschedule: true
      });
    }

    const readyResult = await started.waitForReady(this.gatewayReadyTimeoutMs);
    if (this.pendingRecoverySessions.get(role)?.session === started.session) {
      this.pendingRecoverySessions.delete(role);
    }

    if (isSuperseded()) {
      if (!this.stopped && this.sessions.get(role) === started.session) {
        this.stopSessionQuietly(role, started.generation);
      }
      return supersededOutcome();
    }

    const recordedFatal = started.pendingEntry?.fatalFault ?? null;
    const isCurrentGenSession =
      this.sessions.get(role) === started.session &&
      this.sessionGeneration.get(role) === started.generation;

    const disconnectedReason = started.pendingEntry?.disconnectedReason;
    if (!readyResult.ok || recordedFatal !== null || disconnectedReason !== undefined || !isCurrentGenSession) {
      if (this.sessions.get(role) === started.session) {
        this.stopSessionQuietly(role, started.generation);
      } else {
        try {
          started.session.stop();
        } catch {
          // Ignore stop error on replaced/already-stopped session
        }
      }
      const fatal = Boolean(recordedFatal || (!readyResult.ok && readyResult.fatal));
      const isTimeout =
        recordedFatal === null && !readyResult.ok && readyResult.reason === "gateway_ready_timeout";
      const rawReason =
        recordedFatal?.reason ??
        disconnectedReason ??
        (!readyResult.ok
          ? readyResult.reason
          : ((role === "paperclip"
              ? this.managementHealth.lastError
              : this.options.discord.getBotStatus(role).lastError) ?? "gateway_session_closed"));
      const source: DiscordBotFaultSource =
        recordedFatal?.source ?? (isTimeout ? "gateway_connect" : "gateway_close");
      return this.finishFailedRecovery(role, rawReason, {
        attention: fatal,
        fatal,
        source,
        alreadyEmittedFault: Boolean(started.pendingEntry?.faultEmitted),
        forceReschedule: !fatal
      });
    }

    // Current session generation confirmed READY/RESUMED: complete recovery strictly once.
    inFlightEntry.phase = "reconnecting";
    this.clearRecoveryTimer(role);
    this.recoveryAttempts.delete(role);
    const nowIso = new Date().toISOString();
    this.setDiscordBotState(role, "online", undefined, { authFailed: false });
    if (role === "paperclip") {
      this.setManagementHealth(
        {
          status: "online",
          degraded: false,
          authFailed: false,
          lastError: null,
          reconnectSuppressed: false
        },
        nowIso
      );
    }

    await this.runIsolated(role, "callback_ready", async () => {
      await this.options.coordinator.handleBotReconnect(role);
    });

    const postStatus = this.options.discord.getBotStatus(role);
    const degradedAfterReconnect =
      this.stopped ||
      this.recoveryEpoch.get(role) !== myRecoveryEpoch ||
      this.sessions.get(role) !== started.session ||
      this.sessionGeneration.get(role) !== started.generation ||
      (role === "paperclip"
        ? this.managementHealth.degraded || this.managementHealth.authFailed
        : postStatus.state === "disconnected" || postStatus.state === "attention");
    if (degradedAfterReconnect) {
      return {
        recovered: false,
        state: role === "paperclip" ? this.managementHealth.status : postStatus.state,
        error:
          this.recoveryEpoch.get(role) !== myRecoveryEpoch && !this.stopped
            ? "superseded_by_newer_recovery"
            : ((role === "paperclip" ? this.managementHealth.lastError : postStatus.lastError) ??
              undefined)
      };
    }

    if (role === "paperclip") {
      this.recordManagementRecovered(nowIso, options.updatedToken !== undefined);
    } else {
      this.recordAgentBotRecovered(role, nowIso, readyResult.event, options.updatedToken !== undefined);
    }
    return { recovered: true, state: "online" };
  }

  async runPollTick(): Promise<void> {
    if (this.stopped || this.pollBusy) return;
    this.pollBusy = true;
    try {
      await this.runIsolated("paperclip", "poll_loop", async () => {
        await this.options.coordinator.syncAllThreads();
      });
      await this.runIsolated("paperclip", "poll_loop", async () => {
        await this.options.coordinator.reconcileDeliveryUnknown();
      });
      await this.runIsolated("paperclip", "poll_loop", async () => {
        await this.options.coordinator.drainOutbox();
      });

      if (
        !this.managementHealth.degraded &&
        !this.managementHealth.authFailed &&
        this.options.discord.getBotStatus("paperclip").state === "online"
      ) {
        if (typeof this.options.coordinator.recoverPendingTaskCreations === "function") {
          await this.runIsolated("paperclip", "poll_loop", async () => {
            await this.options.coordinator.recoverPendingTaskCreations!();
          });
        }
        if (typeof this.options.coordinator.recoverIncompleteInboundEvents === "function") {
          await this.runIsolated("paperclip", "poll_loop", async () => {
            await this.options.coordinator.recoverIncompleteInboundEvents!();
          });
        } else if (typeof this.options.coordinator.backfillInboundThreads === "function") {
          await this.runIsolated("paperclip", "poll_loop", async () => {
            await this.options.coordinator.backfillInboundThreads!();
          });
        }
      }

      // Ensure any bot (Paperclip management bot OR agent bots) that degraded at runtime is handled safely
      for (const bot of getEnabledBots(this.options.config)) {
        // Do not reinterpret historical pre-recovery attention/disconnected state from a superseded
        // session generation as a new fault while a fresh recovery session is verifying/handshaking.
        if (this.isAwaitingRecoveryHandshake(bot.role)) {
          continue;
        }
        const status = this.options.discord.getBotStatus(bot.role);
        if (bot.role === "paperclip") {
          if (status.state === "attention" || status.authFailed) {
            this.isolateFailedManagementBot(
              status.lastError ?? 'Paperclip management bot entered "attention" state',
              "rest_auth",
              false
            );
          } else if (
            status.state === "disconnected" &&
            !this.managementHealth.authFailed &&
            !this.managementHealth.reconnectSuppressed &&
            !this.recoveryTimers.has("paperclip")
          ) {
            this.degradeManagementBotTransient(
              status.lastError ?? 'Paperclip management bot entered "disconnected" state',
              "poll_loop",
              false
            );
          }
          continue;
        }

        if (status.state === "attention" && !this.recoveryTimers.has(bot.role)) {
          this.isolateFailedAgentSession(
            bot.role,
            "attention",
            status.lastError ?? `Bot "${bot.role}" entered attention state`
          );
        } else if (
          status.state === "disconnected" &&
          !this.recoveryTimers.has(bot.role) &&
          !this.sessions.has(bot.role)
        ) {
          this.scheduleBotRecovery(bot.role);
        }
      }
    } finally {
      this.pollBusy = false;
    }
  }

  getManagementHealth(): ManagementBotHealth {
    const botStatus = this.options.discord.getBotStatus("paperclip");
    if (!this.started && !this.managementHealth.degraded && !this.managementHealth.authFailed) {
      const degraded = botStatus.state === "disconnected" || botStatus.state === "attention";
      const authFailed = Boolean(botStatus.authFailed);
      return {
        status: botStatus.state,
        degraded,
        authFailed,
        lastError: botStatus.lastError ?? null,
        reconnectSuppressed: authFailed,
        updatedAt: this.managementHealth.updatedAt ?? botStatus.lastTransitionAt ?? null
      };
    }
    if (
      (botStatus.state === "attention" || botStatus.authFailed) &&
      !this.managementHealth.authFailed
    ) {
      return {
        status: "attention",
        degraded: true,
        authFailed: Boolean(botStatus.authFailed || botStatus.state === "attention"),
        lastError: botStatus.lastError ?? this.managementHealth.lastError,
        reconnectSuppressed: true,
        updatedAt: botStatus.lastTransitionAt ?? this.managementHealth.updatedAt
      };
    }
    return { ...this.managementHealth };
  }

  hasPendingRecovery(role: BotRole): boolean {
    return this.recoveryTimers.has(role);
  }

  getSession(role: BotRole): BotSupervisorGatewaySessionLike | undefined {
    return this.sessions.get(role);
  }

  getRecoveryAttemptCount(role: BotRole): number {
    return this.recoveryAttempts.get(role) ?? 0;
  }

  getRecordedFaults(): DiscordBotFaultEvent[] {
    return this.faults.map((f) => ({ ...f }));
  }

  async flushPendingCallbacks(): Promise<void> {
    for (const session of this.sessions.values()) {
      if (typeof session.flushCallbacks === "function") {
        await session.flushCallbacks();
      }
    }
    while (this.pendingWork.size > 0) {
      await Promise.allSettled(Array.from(this.pendingWork));
    }
  }

  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;

    if (
      this.discordFaultListener &&
      typeof this.options.discord.removeBotFaultListener === "function"
    ) {
      this.options.discord.removeBotFaultListener(this.discordFaultListener);
      this.discordFaultListener = null;
    }

    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    for (const timer of this.recoveryTimers.values()) {
      clearTimeout(timer);
    }
    this.recoveryTimers.clear();

    for (const cancel of this.fallbackWaiterCancelers.values()) {
      cancel();
    }
    this.fallbackWaiterCancelers.clear();
    this.pendingRecoverySessions.clear();
    this.inFlightRecoveries.clear();

    for (const [role, session] of this.sessions.entries()) {
      try {
        session.stop();
      } catch (err) {
        this.emitFault({
          role,
          source: "gateway_close",
          error: err instanceof Error ? err.message : String(err),
          timestamp: new Date().toISOString()
        });
      }
    }
    this.sessions.clear();

    await this.flushPendingCallbacks();

    try {
      this.options.discord.dispose?.();
    } catch {
      // Ignore cleanup errors on shutdown
    }

    try {
      this.options.store?.close();
    } catch {
      // Ignore store close errors on shutdown
    }
  }
}

export interface RunCliStartOptions {
  configPath?: string;
  config?: AdapterConfig;
  env?: Record<string, string | undefined>;
  tokens?: Partial<Record<BotRole, string>>;
  discord?: SupervisorDiscordClient;
  coordinator?: BotSupervisorCoordinator;
  store?: SupervisorStoreLike;
  createGatewaySession?: (
    options: DiscordGatewaySessionOptions
  ) => BotSupervisorGatewaySessionLike;
  onBotFault?: (fault: DiscordBotFaultEvent) => void | Promise<void>;
  logger?: BotSupervisorLogger;
  disablePollTimer?: boolean;
  recoveryBaseDelayMs?: number;
  recoveryMaxDelayMs?: number;
  gatewayReadyTimeoutMs?: number;
  gatewayReconnectBaseDelayMs?: number;
  gatewayReconnectMaxDelayMs?: number;
}

export interface RunningCliInstance {
  supervisor: BotSupervisor;
  startResult: BotSupervisorStartResult;
  stop: () => Promise<void>;
}

/**
 * Testable CLI `start` runner: constructs (or accepts injected) dependencies, starts BotSupervisor
 * with resilient single-bot isolation, and returns a clean `stop()` handle without calling `process.exit`.
 */
export async function runCliStart(options: RunCliStartOptions): Promise<RunningCliInstance> {
  const env = options.env ?? process.env;
  const config =
    options.config ??
    (() => {
      if (!options.configPath) {
        throw new Error("runCliStart requires either config or configPath");
      }
      return loadConfig(options.configPath, { env });
    })();

  const tokens = options.tokens ?? collectBotTokens(config, env);
  let storeToManage = options.store;
  const discord: SupervisorDiscordClient =
    options.discord ??
    new DiscordMultiBotClient({
      config,
      tokens
    });

  let coordinator = options.coordinator;
  if (!coordinator) {
    const boardToken = env[config.paperclip.boardTokenEnv]?.trim();
    if (!boardToken) {
      throw new Error(`Missing required environment variable: ${config.paperclip.boardTokenEnv}`);
    }
    const paperclip = new PaperclipHttpClient({
      baseUrl: config.paperclip.baseUrl,
      boardToken
    });
    const stateStore = new StateStore(config.reliability.stateDbPath);
    storeToManage = stateStore;
    const museGate = new MuseGate(config, paperclip, stateStore);
    coordinator = new TeamCoordinator({
      config,
      paperclip,
      discord,
      store: stateStore,
      museGate,
      env
    });
  }

  const supervisor = new BotSupervisor({
    config,
    tokens,
    discord,
    coordinator,
    store: storeToManage,
    createGatewaySession: options.createGatewaySession,
    onBotFault: options.onBotFault,
    logger: options.logger,
    disablePollTimer: options.disablePollTimer,
    recoveryBaseDelayMs: options.recoveryBaseDelayMs,
    recoveryMaxDelayMs: options.recoveryMaxDelayMs,
    gatewayReadyTimeoutMs: options.gatewayReadyTimeoutMs,
    gatewayReconnectBaseDelayMs: options.gatewayReconnectBaseDelayMs,
    gatewayReconnectMaxDelayMs: options.gatewayReconnectMaxDelayMs
  });

  try {
    const startResult = await supervisor.start();
    return {
      supervisor,
      startResult,
      stop: () => supervisor.stop()
    };
  } catch (err) {
    await supervisor.stop();
    throw err;
  }
}

export async function runSelfCheck(
  configPath: string,
  env: Record<string, string | undefined> = process.env
): Promise<number> {
  const result = selfCheckConfig(configPath, env);
  // NEVER print any secret/token value! Only report structural errors, warnings, and missing env var names.
  console.log(
    JSON.stringify(
      {
        command: "self-check",
        configPath,
        ok: result.ok,
        enabledBots: result.enabledBots,
        museEnabled: result.museEnabled,
        missingEnvVars: result.missingEnvVars,
        warnings: result.warnings,
        errors: result.errors
      },
      null,
      2
    )
  );
  return result.ok ? 0 : 1;
}

export async function runVerifyBindings(
  configPath: string,
  env: Record<string, string | undefined> = process.env
): Promise<number> {
  const config = loadConfig(configPath, { env });
  const tokens = collectBotTokens(config, env);
  const discord = new DiscordMultiBotClient({ config, tokens });

  try {
    const verified = await discord.verifyAllEnabledBots();
    const summary = Object.entries(verified).map(([role, info]) => ({
      role,
      botUserId: info?.user.id,
      username: info?.user.username,
      applicationId: info?.application.id,
      applicationName: info?.application.name
    }));

    console.log(
      JSON.stringify(
        {
          command: "verify-bindings",
          ok: true,
          verifiedBots: summary
        },
        null,
        2
      )
    );
    return 0;
  } finally {
    discord.dispose();
  }
}

async function runStartCommand(configPath: string): Promise<number> {
  const running = await runCliStart({ configPath, env: process.env });

  return new Promise<number>((resolveExit) => {
    let shuttingDown = false;
    const shutdown = (): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void running.stop().finally(() => {
        resolveExit(0);
      });
    };

    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });
}

async function main(): Promise<void> {
  const { command, configPath } = parseCliArgs(process.argv);
  try {
    let exitCode = 0;
    if (command === "self-check") {
      exitCode = await runSelfCheck(configPath);
    } else if (command === "verify-bindings") {
      exitCode = await runVerifyBindings(configPath);
    } else if (command === "start") {
      exitCode = await runStartCommand(configPath);
    } else {
      console.error(`Unknown command "${command}". Supported: self-check, verify-bindings, start`);
      exitCode = 2;
    }
    process.exit(exitCode);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return pathToFileURL(resolve(entry)).href === import.meta.url;
  }
}

if (isMainModule()) {
  void main();
}
