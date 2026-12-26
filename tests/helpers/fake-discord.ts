import { getConfiguredBots, isBotEnabled } from "../../src/config.js";
import { DiscordApiError } from "../../src/discord-client.js";
import { DISCORD_NO_MENTIONS } from "../../src/redaction.js";
import type {
  AdapterConfig,
  BotRole,
  DiscordActionRowComponent,
  DiscordAllowedMentions,
  DiscordApi,
  DiscordApplication,
  DiscordBotConnectionState,
  DiscordBotStatus,
  DiscordInboundMessageEvent,
  DiscordInteractionResponse,
  DiscordMessage,
  DiscordPostMessagePayload,
  DiscordPostMessageResult,
  DiscordSlashCommandDefinition,
  DiscordUser
} from "../../src/types.js";
import { createTestBotTokens } from "./fixtures.js";

export interface RecordedDiscordRestCall {
  method: "POST" | "PATCH" | "DELETE" | "PUT" | "GET";
  operation:
    | "postMessage"
    | "editMessage"
    | "deleteMessage"
    | "createThread"
    | "registerGuildCommands"
    | "respondToInteraction"
    | "editOriginalInteractionResponse"
    | "listChannelMessages";
  botRole: BotRole;
  channelId?: string;
  messageId?: string;
  interactionId?: string;
  interactionToken?: string;
  query?: {
    after?: string;
    before?: string;
    limit?: number;
  };
  payload?: {
    content?: string;
    allowed_mentions?: DiscordAllowedMentions;
    components?: DiscordActionRowComponent[];
    ephemeral?: boolean;
    deferred?: boolean;
    attachments?: unknown[];
    files?: unknown[];
  };
}

export interface RecordedInteractionResponse {
  botRole: BotRole;
  interactionId: string;
  interactionToken: string;
  content: string;
  ephemeral?: boolean;
  deferred?: boolean;
  edited?: boolean;
  components?: DiscordActionRowComponent[];
  allowedMentions: DiscordAllowedMentions;
}

export interface RecordedInteractionEdit {
  botRole: BotRole;
  interactionToken: string;
  interactionId?: string;
  content: string;
  ephemeral?: boolean;
  components?: DiscordActionRowComponent[];
  allowedMentions: DiscordAllowedMentions;
}

export type InjectedPostFault =
  | { type: "rate_limited"; retryAfterMs: number }
  | { type: "ambiguous_landed"; status?: number }
  | { type: "ambiguous_not_landed"; status?: number }
  | { type: "transient"; status?: number }
  | { type: "permanent"; status?: number };

export interface TokenIdentityRecord {
  user: DiscordUser;
  application: DiscordApplication;
}

export interface FakeDiscordOptions {
  config: AdapterConfig;
  tokens?: Partial<Record<BotRole, string>>;
  tokenIdentities?: Record<string, TokenIdentityRecord>;
  invalidTokens?: string[];
  now?: () => Date;
}

/**
 * Realistic offline 4-Bot Discord REST + Multi-Gateway Simulator (A01-A11):
 * - Enforces token -> real verified Bot User ID (`message.author.id` cannot be spoofed!)
 * - Records every POST/PATCH/interaction payload to assert `allowed_mentions: { parse: [] }` & zero attachments
 * - Supports fault injection: 429 Retry-After, ambiguous landed/not-landed send timeout, list probe failure,
 *   single-bot disconnect/reconnect, edit/delete failures, and out-of-order / empty-content multi-bot delivery.
 */
export class FakeDiscordPlatform implements DiscordApi {
  private readonly config: AdapterConfig;
  private readonly tokens: Partial<Record<BotRole, string>>;
  private readonly tokenRegistry = new Map<string, TokenIdentityRecord>();
  private readonly statuses = new Map<BotRole, DiscordBotStatus>();
  private readonly nowFn: () => Date;

  private snowflakeSeq = 900000000000000000n;

  // Discord state
  public readonly threads = new Map<string, { id: string; name: string; parentId: string }>();
  public readonly messagesByChannel = new Map<string, DiscordMessage[]>();
  public readonly registeredCommands: Array<{
    botRole: BotRole;
    guildId: string;
    commands: DiscordSlashCommandDefinition[];
  }> = [];

  // Telemetry
  public readonly restCalls: RecordedDiscordRestCall[] = [];
  public readonly interactionResponses: RecordedInteractionResponse[] = [];
  public readonly interactionEdits: RecordedInteractionEdit[] = [];

  // Fault injection queues
  private readonly postFaultQueues = new Map<BotRole, InjectedPostFault[]>();
  private readonly listMessagesFaults = new Map<string, Error>();
  private readonly verifyIdentityFaults = new Map<BotRole, Error>();
  private readonly editMessageFaults = new Set<string>();
  private readonly deleteMessageFaults = new Set<string>();

  constructor(options: FakeDiscordOptions) {
    this.config = options.config;
    this.tokens = options.tokens ?? createTestBotTokens();
    this.nowFn = options.now ?? (() => new Date());

    const invalidSet = new Set(options.invalidTokens ?? []);
    const nowIso = this.nowFn().toISOString();
    for (const bot of getConfiguredBots(this.config)) {
      const enabled = isBotEnabled(bot, bot.role);
      this.statuses.set(bot.role, {
        role: bot.role,
        enabled,
        state: enabled ? "online" : "offline",
        verified: enabled,
        botUserId: bot.botUserId,
        applicationId: bot.applicationId,
        lastTransitionAt: nowIso
      });

      const tok = this.tokens[bot.role];
      if (tok && !invalidSet.has(tok) && !options.tokenIdentities?.[tok]) {
        this.tokenRegistry.set(tok, {
          user: {
            id: bot.botUserId,
            username: bot.displayName ?? bot.role,
            bot: true
          },
          application: {
            id: bot.applicationId,
            name: `${bot.displayName ?? bot.role} App`
          }
        });
      }
    }

    if (options.tokenIdentities) {
      for (const [tok, identity] of Object.entries(options.tokenIdentities)) {
        this.tokenRegistry.set(tok, identity);
      }
    }
  }

  nextSnowflake(): string {
    this.snowflakeSeq += 1n;
    return this.snowflakeSeq.toString();
  }

  // ---------- Fault Injection Helpers ----------

  injectPostFault(role: BotRole, fault: InjectedPostFault): void {
    const queue = this.postFaultQueues.get(role) ?? [];
    queue.push(fault);
    this.postFaultQueues.set(role, queue);
  }

  setListMessagesFault(channelId: string, error: Error | null): void {
    if (error === null) {
      this.listMessagesFaults.delete(channelId);
    } else {
      this.listMessagesFaults.set(channelId, error);
    }
  }

  setVerifyIdentityFault(role: BotRole, error: Error | null): void {
    if (error === null) {
      this.verifyIdentityFaults.delete(role);
    } else {
      this.verifyIdentityFaults.set(role, error);
    }
  }

  failEditForMessage(messageId: string): void {
    this.editMessageFaults.add(messageId);
  }

  failDeleteForMessage(messageId: string): void {
    this.deleteMessageFaults.add(messageId);
  }

  // ---------- Channel History & Multi-Bot Event Simulation ----------

  seedMessageInChannel(msg: DiscordMessage): DiscordMessage {
    const list = this.messagesByChannel.get(msg.channelId) ?? [];
    list.push(structuredClone(msg));
    this.messagesByChannel.set(msg.channelId, list);
    return structuredClone(msg);
  }

  getChannelMessages(channelId: string): DiscordMessage[] {
    return (this.messagesByChannel.get(channelId) ?? []).map((m) => structuredClone(m));
  }

  /**
   * Simulates Discord delivering the SAME human message across multiple enabled bot gateways,
   * with configurable delivery order (e.g. non-content-intent bots sending empty content FIRST!),
   * duplicates, and out-of-order arrivals (A09).
   */
  buildMultiBotDeliverySequence(
    canonicalMessage: DiscordMessage,
    options: {
      deliveryOrder?: BotRole[];
      duplicateRoles?: BotRole[];
      stripContentForNoIntentBots?: boolean;
      recordInHistory?: boolean;
    } = {}
  ): DiscordInboundMessageEvent[] {
    if (options.recordInHistory !== false) {
      this.seedMessageInChannel(canonicalMessage);
    }

    const order: BotRole[] = options.deliveryOrder ?? [
      "codex",
      "antigravity",
      "muse",
      "paperclip"
    ];
    const fullSequence: BotRole[] = [...order, ...(options.duplicateRoles ?? [])];
    const strip = options.stripContentForNoIntentBots ?? true;

    const events: DiscordInboundMessageEvent[] = [];
    for (const role of fullSequence) {
      const botCfg = this.config.bots[role];
      const hasIntent = botCfg?.hasMessageContentIntent === true;
      const cloned = structuredClone(canonicalMessage);
      if (strip && !hasIntent) {
        cloned.content = "";
      }
      events.push({
        receivedByBot: role,
        receiverHasMessageContentIntent: hasIntent,
        message: cloned
      });
    }
    return events;
  }

  // ---------- Token & Identity Resolution ----------

  private resolveVerifiedIdentity(role: BotRole): TokenIdentityRecord {
    const bot = this.config.bots[role];
    if (!bot || !isBotEnabled(bot, role)) {
      throw new DiscordApiError({
        message: `Bot "${role}" is not enabled`,
        kind: "bot_unavailable",
        botRole: role
      });
    }
    const token = this.tokens[role]?.trim();
    if (!token) {
      throw new DiscordApiError({
        message: `Missing token for bot "${role}"`,
        kind: "bot_unavailable",
        botRole: role
      });
    }
    const identity = this.tokenRegistry.get(token);
    if (!identity) {
      this.setBotConnectionState(role, "attention", "HTTP 401 Invalid Bot Token");
      throw new DiscordApiError({
        message: `Invalid Discord token for bot "${role}" (HTTP 401)`,
        kind: "permanent",
        botRole: role,
        status: 401
      });
    }
    return identity;
  }

  private assertOperational(role: BotRole): TokenIdentityRecord {
    const identity = this.resolveVerifiedIdentity(role);
    const status = this.statuses.get(role);
    if (status && (status.state === "disconnected" || status.state === "attention")) {
      throw new DiscordApiError({
        message: `Bot "${role}" is ${status.state}; send paused without impersonation`,
        kind: "bot_unavailable",
        botRole: role
      });
    }
    return identity;
  }

  // ---------- DiscordApi Implementation ----------

  async verifyBotIdentity(
    role: BotRole
  ): Promise<{ user: DiscordUser; application: DiscordApplication }> {
    const bot = this.config.bots[role];
    if (!bot || !isBotEnabled(bot, role)) {
      throw new DiscordApiError({
        message: `Bot "${role}" is not configured or enabled`,
        kind: "bot_unavailable",
        botRole: role
      });
    }
    const injectedVerifyFault = this.verifyIdentityFaults.get(role);
    if (injectedVerifyFault) {
      throw injectedVerifyFault;
    }
    const identity = this.resolveVerifiedIdentity(role);
    const mismatches: string[] = [];
    if (identity.user.id !== bot.botUserId) {
      mismatches.push(`expected botUserId=${bot.botUserId}, got ${identity.user.id}`);
    }
    if (identity.application.id !== bot.applicationId) {
      mismatches.push(`expected applicationId=${bot.applicationId}, got ${identity.application.id}`);
    }
    if (identity.user.bot === false) {
      mismatches.push("credential belongs to non-bot user account");
    }
    if (mismatches.length > 0) {
      const msg = `Bot "${role}" identity mismatch: ${mismatches.join("; ")}`;
      this.setBotConnectionState(role, "attention", msg);
      throw new DiscordApiError({
        message: msg,
        kind: "identity_mismatch",
        botRole: role
      });
    }

    this.statuses.set(role, {
      role,
      enabled: true,
      state: "online",
      verified: true,
      botUserId: identity.user.id,
      applicationId: identity.application.id,
      lastTransitionAt: this.nowFn().toISOString()
    });
    return structuredClone(identity);
  }

  async verifyAllEnabledBots(): Promise<
    Partial<Record<BotRole, { user: DiscordUser; application: DiscordApplication }>>
  > {
    const result: Partial<Record<BotRole, { user: DiscordUser; application: DiscordApplication }>> =
      {};
    const seenUsers = new Map<string, BotRole>();
    const seenApps = new Map<string, BotRole>();

    for (const bot of getConfiguredBots(this.config)) {
      if (!isBotEnabled(bot, bot.role)) continue;
      const verified = await this.verifyBotIdentity(bot.role);
      if (seenUsers.has(verified.user.id)) {
        throw new DiscordApiError({
          message: `Duplicate live botUserId ${verified.user.id} between ${seenUsers.get(verified.user.id)} and ${bot.role}`,
          kind: "identity_mismatch",
          botRole: bot.role
        });
      }
      if (seenApps.has(verified.application.id)) {
        throw new DiscordApiError({
          message: `Duplicate live applicationId ${verified.application.id} between ${seenApps.get(verified.application.id)} and ${bot.role}`,
          kind: "identity_mismatch",
          botRole: bot.role
        });
      }
      seenUsers.set(verified.user.id, bot.role);
      seenApps.set(verified.application.id, bot.role);
      result[bot.role] = verified;
    }
    return result;
  }

  async registerGuildCommands(
    guildId: string,
    commands: DiscordSlashCommandDefinition[]
  ): Promise<void> {
    this.assertOperational("paperclip");
    this.registeredCommands.push({
      botRole: "paperclip",
      guildId,
      commands: structuredClone(commands)
    });
    this.restCalls.push({
      method: "PUT",
      operation: "registerGuildCommands",
      botRole: "paperclip"
    });
  }

  async createThread(
    parentChannelId: string,
    name: string,
    _options?: { autoArchiveDuration?: number; startMessageId?: string }
  ): Promise<{ id: string; name: string; parentId: string }> {
    this.assertOperational("paperclip");
    const id = this.nextSnowflake();
    const thread = { id, name: name.slice(0, 100), parentId: parentChannelId };
    this.threads.set(id, thread);
    this.messagesByChannel.set(id, []);
    this.restCalls.push({
      method: "POST",
      operation: "createThread",
      botRole: "paperclip",
      channelId: parentChannelId
    });
    return thread;
  }

  async postMessage(
    role: BotRole,
    channelId: string,
    payload: DiscordPostMessagePayload
  ): Promise<DiscordPostMessageResult> {
    const identity = this.assertOperational(role);

    this.restCalls.push({
      method: "POST",
      operation: "postMessage",
      botRole: role,
      channelId,
      payload: {
        content: payload.content,
        allowed_mentions: DISCORD_NO_MENTIONS,
        components: payload.components ? structuredClone(payload.components) : undefined
      }
    });

    const faultQueue = this.postFaultQueues.get(role);
    const fault = faultQueue?.shift();

    if (fault) {
      if (fault.type === "rate_limited") {
        throw new DiscordApiError({
          message: `429 Rate limited for ${role}; retry after ${fault.retryAfterMs}ms`,
          kind: "rate_limited",
          botRole: role,
          status: 429,
          retryAfterMs: fault.retryAfterMs
        });
      }
      if (fault.type === "ambiguous_landed") {
        // Message ACTUALLY landed on Discord before client timed out!
        const landedId = this.nextSnowflake();
        this.seedMessageInChannel({
          id: landedId,
          channelId,
          guildId: this.config.discord.guildId,
          content: payload.content,
          author: { ...identity.user },
          timestamp: this.nowFn().toISOString()
        });
        throw new DiscordApiError({
          message: `Ambiguous timeout after message landed on Discord (${role})`,
          kind: "ambiguous",
          botRole: role,
          status: fault.status ?? 504
        });
      }
      if (fault.type === "ambiguous_not_landed") {
        throw new DiscordApiError({
          message: `Ambiguous timeout before message landed on Discord (${role})`,
          kind: "ambiguous",
          botRole: role,
          status: fault.status ?? 504
        });
      }
      if (fault.type === "transient") {
        throw new DiscordApiError({
          message: `Transient Discord HTTP ${fault.status ?? 500} (${role})`,
          kind: "transient",
          botRole: role,
          status: fault.status ?? 500
        });
      }
      if (fault.type === "permanent") {
        throw new DiscordApiError({
          message: `Permanent Discord HTTP ${fault.status ?? 403} (${role})`,
          kind: "permanent",
          botRole: role,
          status: fault.status ?? 403
        });
      }
    }

    const messageId = this.nextSnowflake();
    // Strict A10 invariant: author.id is ALWAYS derived from calling Bot's verified token identity!
    this.seedMessageInChannel({
      id: messageId,
      channelId,
      guildId: this.config.discord.guildId,
      content: payload.content,
      author: { ...identity.user },
      timestamp: this.nowFn().toISOString()
    });

    return {
      id: messageId,
      channelId,
      authorId: identity.user.id,
      content: payload.content,
      allowedMentions: DISCORD_NO_MENTIONS
    };
  }

  async editMessage(
    role: BotRole,
    channelId: string,
    messageId: string,
    payload: DiscordPostMessagePayload
  ): Promise<DiscordPostMessageResult> {
    const identity = this.assertOperational(role);

    this.restCalls.push({
      method: "PATCH",
      operation: "editMessage",
      botRole: role,
      channelId,
      messageId,
      payload: {
        content: payload.content,
        allowed_mentions: DISCORD_NO_MENTIONS,
        components: payload.components ? structuredClone(payload.components) : undefined
      }
    });

    if (this.editMessageFaults.has(messageId)) {
      throw new DiscordApiError({
        message: `Cannot edit message ${messageId}`,
        kind: "permanent",
        botRole: role,
        status: 403
      });
    }

    const list = this.messagesByChannel.get(channelId) ?? [];
    const target = list.find((m) => m.id === messageId);
    if (!target) {
      throw new DiscordApiError({
        message: `Message ${messageId} not found in channel ${channelId}`,
        kind: "permanent",
        botRole: role,
        status: 404
      });
    }
    if (target.author.id !== identity.user.id) {
      throw new DiscordApiError({
        message: `Bot ${role} (${identity.user.id}) cannot edit message owned by ${target.author.id}`,
        kind: "permanent",
        botRole: role,
        status: 403
      });
    }

    target.content = payload.content;
    return {
      id: messageId,
      channelId,
      authorId: identity.user.id,
      content: payload.content,
      allowedMentions: DISCORD_NO_MENTIONS
    };
  }

  async deleteMessage(role: BotRole, channelId: string, messageId: string): Promise<void> {
    this.assertOperational(role);

    this.restCalls.push({
      method: "DELETE",
      operation: "deleteMessage",
      botRole: role,
      channelId,
      messageId
    });

    if (this.deleteMessageFaults.has(messageId)) {
      throw new DiscordApiError({
        message: `Cannot delete message ${messageId}`,
        kind: "permanent",
        botRole: role,
        status: 403
      });
    }

    const list = this.messagesByChannel.get(channelId) ?? [];
    this.messagesByChannel.set(
      channelId,
      list.filter((m) => m.id !== messageId)
    );
  }

  async listChannelMessages(
    role: BotRole,
    channelId: string,
    options: { after?: string; before?: string; limit?: number } = {}
  ): Promise<DiscordMessage[]> {
    this.resolveVerifiedIdentity(role);
    this.restCalls.push({
      method: "GET",
      operation: "listChannelMessages",
      botRole: role,
      channelId,
      query: { after: options.after, before: options.before, limit: options.limit }
    });

    const fault = this.listMessagesFaults.get(channelId);
    if (fault) {
      throw fault;
    }

    const compareSnowflakes = (a: string, b: string): number => {
      try {
        const ai = BigInt(a);
        const bi = BigInt(b);
        return ai < bi ? -1 : ai > bi ? 1 : 0;
      } catch {
        return a < b ? -1 : a > b ? 1 : 0;
      }
    };

    let list = (this.messagesByChannel.get(channelId) ?? []).map((m) => structuredClone(m));
    list.sort((a, b) => compareSnowflakes(a.id, b.id));

    const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
    if (options.after !== undefined) {
      list = list.filter((m) => compareSnowflakes(m.id, options.after!) > 0);
      // Real Discord v10 GET /channels/{id}/messages?after={id}&limit={limit}:
      // returns the EARLIEST `limit` messages strictly after `after`, ordered newest-first.
      return list.slice(0, limit).reverse();
    }

    if (options.before) list = list.filter(m => compareSnowflakes(m.id, options.before!) < 0);
    // Without `after`, Discord REST returns the most recent `limit` messages, newest-first.
    return list.slice(-limit).reverse();
  }

  async respondToInteraction(
    role: BotRole,
    interactionId: string,
    interactionToken: string,
    payload: DiscordInteractionResponse
  ): Promise<void> {
    if (role !== "paperclip") {
      throw new DiscordApiError({
        message: `Only Paperclip Bot may respond to interactions; refused for "${role}"`,
        kind: "forbidden_role_action",
        botRole: role
      });
    }
    this.assertOperational("paperclip");

    const content = payload.content ?? "";

    this.restCalls.push({
      method: "POST",
      operation: "respondToInteraction",
      botRole: role,
      interactionId,
      interactionToken,
      payload: {
        content,
        allowed_mentions: DISCORD_NO_MENTIONS,
        ephemeral: payload.ephemeral,
        deferred: payload.deferred,
        components: payload.components ? structuredClone(payload.components) : undefined
      }
    });

    this.interactionResponses.push({
      botRole: role,
      interactionId,
      interactionToken,
      content,
      ephemeral: payload.ephemeral,
      deferred: payload.deferred,
      components: payload.components ? structuredClone(payload.components) : undefined,
      allowedMentions: DISCORD_NO_MENTIONS
    });
  }

  async editOriginalInteractionResponse(
    interactionToken: string,
    payload: DiscordInteractionResponse
  ): Promise<void> {
    const bot = this.config.bots.paperclip;
    if (!bot || !isBotEnabled(bot, "paperclip")) {
      throw new DiscordApiError({
        message: `Bot "paperclip" is not enabled`,
        kind: "bot_unavailable",
        botRole: "paperclip"
      });
    }
    if (!interactionToken || !interactionToken.trim()) {
      throw new DiscordApiError({
        message: "Missing interaction token for editOriginalInteractionResponse",
        kind: "permanent",
        botRole: "paperclip",
        status: 401
      });
    }

    const content = payload.content ?? "";
    const clonedComponents =
      payload.components !== undefined ? structuredClone(payload.components) : undefined;

    this.restCalls.push({
      method: "PATCH",
      operation: "editOriginalInteractionResponse",
      botRole: "paperclip",
      interactionToken,
      payload: {
        content,
        allowed_mentions: DISCORD_NO_MENTIONS,
        ephemeral: payload.ephemeral,
        components: clonedComponents
      }
    });

    // Update the matching deferred entry in-place (preserving `deferred: true` and `allowedMentions`)
    let matched: RecordedInteractionResponse | undefined;
    for (let i = this.interactionResponses.length - 1; i >= 0; i -= 1) {
      const entry = this.interactionResponses[i]!;
      if (entry.interactionToken === interactionToken && entry.deferred && !entry.edited) {
        matched = entry;
        break;
      }
    }
    if (!matched) {
      for (let i = this.interactionResponses.length - 1; i >= 0; i -= 1) {
        const entry = this.interactionResponses[i]!;
        if (entry.interactionToken === interactionToken) {
          matched = entry;
          break;
        }
      }
    }

    if (matched) {
      matched.content = content;
      matched.edited = true;
      if (clonedComponents !== undefined) {
        matched.components = structuredClone(clonedComponents);
      }
      if (payload.ephemeral !== undefined) {
        matched.ephemeral = payload.ephemeral;
      }
      matched.allowedMentions = DISCORD_NO_MENTIONS;
    }

    this.interactionEdits.push({
      botRole: "paperclip",
      interactionToken,
      interactionId: matched?.interactionId,
      content,
      ephemeral: payload.ephemeral ?? matched?.ephemeral,
      components: clonedComponents,
      allowedMentions: DISCORD_NO_MENTIONS
    });
  }

  getBotStatus(role: BotRole): DiscordBotStatus {
    const s = this.statuses.get(role);
    if (s) return { ...s };
    return {
      role,
      enabled: false,
      state: "offline",
      verified: false,
      botUserId: "",
      applicationId: "",
      lastTransitionAt: this.nowFn().toISOString()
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
    const authFailed =
      options?.authFailed !== undefined
        ? options.authFailed
        : state === "online"
          ? false
          : prev?.authFailed;
    this.statuses.set(role, {
      role,
      enabled: bot ? isBotEnabled(bot, role) : false,
      state,
      verified: prev?.verified ?? false,
      botUserId: bot?.botUserId ?? prev?.botUserId ?? "",
      applicationId: bot?.applicationId ?? prev?.applicationId ?? "",
      lastError: error,
      lastTransitionAt: this.nowFn().toISOString(),
      ...(authFailed !== undefined ? { authFailed } : {})
    });
  }

  // ---------- Assertions Helpers ----------

  assertAllMutationsDisableMentionsAndAttachments(): void {
    for (const call of this.restCalls) {
      if (
        call.operation === "postMessage" ||
        call.operation === "editMessage" ||
        call.operation === "respondToInteraction" ||
        call.operation === "editOriginalInteractionResponse"
      ) {
        if (
          !call.payload?.allowed_mentions ||
          !Array.isArray(call.payload.allowed_mentions.parse) ||
          call.payload.allowed_mentions.parse.length !== 0
        ) {
          throw new Error(
            `Expected allowed_mentions: { parse: [] } on ${call.operation} by ${call.botRole}`
          );
        }
        if (call.payload.attachments && call.payload.attachments.length > 0) {
          throw new Error(`Forbidden attachments found on ${call.operation} by ${call.botRole}`);
        }
        if (call.payload.files && call.payload.files.length > 0) {
          throw new Error(`Forbidden files found on ${call.operation} by ${call.botRole}`);
        }
      }
    }
  }
}
