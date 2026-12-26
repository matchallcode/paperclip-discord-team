import { EventEmitter } from "node:events";
import { WebSocketShardEvents } from "@discordjs/ws";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BotSupervisor, runCliStart } from "../src/cli.js";
import { TeamCoordinator } from "../src/coordinator.js";
import {
  DiscordApiError,
  type DiscordBotFaultEvent,
  type DiscordGatewayManagerLike,
  DiscordGatewaySession,
  DiscordMultiBotClient,
  type GatewayWebSocketLike,
  verifyBotIdentitiesResilient
} from "../src/discord-client.js";
import { StateStore } from "../src/store.js";
import type { BotRole } from "../src/types.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import {
  createTestBotTokens,
  createTestConfig,
  createTestEnv,
  createVirtualClock,
  TEST_IDS
} from "./helpers/fixtures.js";

class MockGatewayManager extends EventEmitter implements DiscordGatewayManagerLike {
  public connectCalled = 0;
  public destroyCalled = 0;
  public connectError: Error | null = null;

  async connect(): Promise<void> {
    this.connectCalled += 1;
    if (this.connectError) {
      throw this.connectError;
    }
  }

  async destroy(options?: { code?: number; reason?: string }): Promise<void> {
    this.destroyCalled += 1;
    this.emit(WebSocketShardEvents.Closed, options?.code ?? 1000);
  }
}

interface MockRestServerState {
  verifyOverrideByRole: Partial<Record<BotRole, { status: number; body?: unknown }>>;
  postOverrideByRole: Partial<Record<BotRole, { status: number; body?: unknown }>>;
  messagesByChannel: Map<
    string,
    Array<{
      id: string;
      content: string;
      authorId: string;
      authorBot?: boolean;
      authorUsername?: string;
    }>
  >;
  registeredCommandsCount: number;
  revokedTokens?: Set<string>;
  extraTokens?: Map<string, { role: BotRole; userId: string; appId: string; bot?: boolean }>;
  verifyCountsByRole?: Partial<Record<BotRole, number>>;
  interactionCallbacks?: Array<{
    interactionId: string;
    interactionToken: string;
    body?: Record<string, unknown>;
  }>;
  interactionEdits?: Array<{
    appId: string;
    interactionToken: string;
    hasAuthorizationHeader: boolean;
    body?: Record<string, unknown>;
  }>;
}

function createMockDiscordRestFetch(state: MockRestServerState): typeof fetch {
  let msgSeq = 910000000000000000n;
  let threadSeq = 920000000000000000n;

  const tokenToRole = new Map<
    string,
    { role: BotRole; userId: string; appId: string; bot?: boolean }
  >([
    [
      `Bot ${TEST_IDS.bots.paperclip.token}`,
      {
        role: "paperclip",
        userId: TEST_IDS.bots.paperclip.userId,
        appId: TEST_IDS.bots.paperclip.appId,
        bot: true
      }
    ],
    [
      `Bot ${TEST_IDS.bots.codex.token}`,
      {
        role: "codex",
        userId: TEST_IDS.bots.codex.userId,
        appId: TEST_IDS.bots.codex.appId,
        bot: true
      }
    ],
    [
      `Bot ${TEST_IDS.bots.antigravity.token}`,
      {
        role: "antigravity",
        userId: TEST_IDS.bots.antigravity.userId,
        appId: TEST_IDS.bots.antigravity.appId,
        bot: true
      }
    ]
  ]);

  const json = (status: number, data: unknown) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json" }
    });

  return (async (input, init) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const auth = headers.get("authorization");
    const body =
      typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;

    // Discord v10 webhook interaction edit: PATCH /webhooks/{appId}/{token}/messages/@original (auth: false)
    const webhookEditMatch = url.match(
      /\/webhooks\/([^/]+)\/([^/]+)\/messages\/(?:@original|%40original)(?:\?|$)/
    );
    if (method === "PATCH" && webhookEditMatch) {
      const appId = decodeURIComponent(webhookEditMatch[1]!);
      const interactionToken = decodeURIComponent(webhookEditMatch[2]!);
      if (auth) {
        return json(400, {
          message: "PATCH /webhooks/{appId}/{token}/messages/@original must not send Bot Authorization"
        });
      }
      const allowedMentions = body?.allowed_mentions as { parse?: unknown } | undefined;
      if (
        !allowedMentions ||
        !Array.isArray(allowedMentions.parse) ||
        allowedMentions.parse.length !== 0
      ) {
        return json(400, {
          message: "Missing or non-empty allowed_mentions.parse on interaction edit"
        });
      }
      state.interactionEdits?.push({
        appId,
        interactionToken,
        hasAuthorizationHeader: Boolean(auth),
        body
      });
      return json(200, {
        id: "ix-original-msg",
        content: String(body?.content ?? ""),
        allowed_mentions: allowedMentions
      });
    }

    const rawToken = auth?.startsWith("Bot ") ? auth.slice(4).trim() : null;
    if (rawToken && state.revokedTokens?.has(rawToken)) {
      return json(401, { message: "401: Unauthorized (token revoked)" });
    }
    const bot = auth ? (state.extraTokens?.get(auth) ?? tokenToRole.get(auth)) : undefined;
    if (!bot) return json(401, { message: "401: Unauthorized" });

    if (url.endsWith("/users/@me")) {
      if (state.verifyCountsByRole) {
        state.verifyCountsByRole[bot.role] = (state.verifyCountsByRole[bot.role] ?? 0) + 1;
      }
      const ov = state.verifyOverrideByRole[bot.role];
      if (ov) return json(ov.status, ov.body ?? { message: `HTTP ${ov.status}` });
      return json(200, { id: bot.userId, username: bot.role, bot: bot.bot ?? true });
    }
    if (url.endsWith("/oauth2/applications/@me")) {
      const ov = state.verifyOverrideByRole[bot.role];
      if (ov) return json(ov.status, ov.body ?? { message: `HTTP ${ov.status}` });
      return json(200, { id: bot.appId, name: `${bot.role} App` });
    }
    if (method === "PUT" && url.includes("/commands")) {
      state.registeredCommandsCount += 1;
      return json(200, body ?? []);
    }
    const threadMatch = url.match(/\/channels\/([^/]+)\/threads$/);
    if (method === "POST" && threadMatch) {
      threadSeq += 1n;
      const id = threadSeq.toString();
      state.messagesByChannel.set(id, []);
      return json(201, {
        id,
        name: String(body?.name ?? "thread"),
        parent_id: decodeURIComponent(threadMatch[1]!)
      });
    }
    const msgMatch = url.match(/\/channels\/([^/?]+)\/messages/);
    if (msgMatch) {
      const channelId = decodeURIComponent(msgMatch[1]!);
      if (method === "GET") {
        const parsedUrl = new URL(url);
        const afterParam = parsedUrl.searchParams.get("after");
        const limitParam = Number(parsedUrl.searchParams.get("limit") ?? "50");
        const limit = Number.isFinite(limitParam)
          ? Math.min(Math.max(limitParam, 1), 100)
          : 50;
        let list = [...(state.messagesByChannel.get(channelId) ?? [])];
        list.sort((a, b) => {
          const ai = BigInt(a.id);
          const bi = BigInt(b.id);
          return ai < bi ? -1 : ai > bi ? 1 : 0;
        });
        if (afterParam) {
          const afterBig = BigInt(afterParam);
          list = list.filter((m) => BigInt(m.id) > afterBig).slice(0, limit).reverse();
        } else {
          list = list.slice(-limit).reverse();
        }
        return json(
          200,
          list.map((m) => ({
            id: m.id,
            channel_id: channelId,
            content: m.content,
            author: {
              id: m.authorId,
              username: m.authorUsername ?? "Bot",
              bot: m.authorBot ?? true
            },
            timestamp: "2026-12-25T10:00:00.000Z"
          }))
        );
      }
      if (method === "POST") {
        const ov = state.postOverrideByRole[bot.role];
        if (ov) return json(ov.status, ov.body ?? { message: `HTTP ${ov.status}` });
        msgSeq += 1n;
        const id = msgSeq.toString();
        const content = String(body?.content ?? "");
        const list = state.messagesByChannel.get(channelId) ?? [];
        list.push({ id, content, authorId: bot.userId, authorBot: true, authorUsername: bot.role });
        state.messagesByChannel.set(channelId, list);
        return json(200, {
          id,
          channel_id: channelId,
          content,
          author: { id: bot.userId }
        });
      }
    }
    const callbackMatch = url.match(/\/interactions\/([^/]+)\/([^/]+)\/callback$/);
    if (method === "POST" && callbackMatch) {
      state.interactionCallbacks?.push({
        interactionId: decodeURIComponent(callbackMatch[1]!),
        interactionToken: decodeURIComponent(callbackMatch[2]!),
        body
      });
      return new Response(null, { status: 204 });
    }
    return json(404, { message: "Not Found" });
  }) as typeof fetch;
}

describe("P1-06: Gateway Async Callback Isolation & Single-Bot Startup/Runtime Fault Isolation", () => {
  const unhandledRejections: unknown[] = [];
  const onUnhandledRejection = (reason: unknown): void => {
    unhandledRejections.push(reason);
  };

  const supervisorsToStop: BotSupervisor[] = [];
  const sessionsToStop: DiscordGatewaySession[] = [];
  const clientsToDispose: DiscordMultiBotClient[] = [];
  const storesToClose: StateStore[] = [];

  beforeEach(() => {
    unhandledRejections.length = 0;
    process.on("unhandledRejection", onUnhandledRejection);
  });

  afterEach(async () => {
    while (supervisorsToStop.length > 0) {
      await supervisorsToStop.pop()?.stop();
    }
    while (sessionsToStop.length > 0) {
      sessionsToStop.pop()?.stop();
    }
    while (clientsToDispose.length > 0) {
      clientsToDispose.pop()?.dispose();
    }
    while (storesToClose.length > 0) {
      try {
        storesToClose.pop()?.close();
      } catch {
        // already closed by supervisor.stop()
      }
    }
    // Give Node's microtask/event loop a tick to surface any stray unhandled rejections
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off("unhandledRejection", onUnhandledRejection);
    expect(unhandledRejections).toEqual([]);
  });

  it("P1-06: isolates sync & async callback rejections in DiscordGatewaySession (createWebSocket shim path) with zero unhandled rejections while healthy sibling bot stays unaffected", async () => {
    const faults: DiscordBotFaultEvent[] = [];
    const createMockSocket = () => {
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const ws = {
        readyState: 1,
        send: () => {},
        close: () => {
          for (const fn of listeners.get("close") ?? []) fn({ code: 1000, reason: "shutdown" });
        },
        addEventListener(type: string, listener: (ev: unknown) => void) {
          const list = listeners.get(type) ?? [];
          list.push(listener);
          listeners.set(type, list);
        }
      } as GatewayWebSocketLike;
      return {
        ws,
        emit(type: string, ev: unknown) {
          for (const fn of listeners.get(type) ?? []) fn(ev);
        }
      };
    };

    const faultySock = createMockSocket();
    const healthySock = createMockSocket();
    const healthyReceived: string[] = [];
    let msgToggle = 0;

    const faultySession = new DiscordGatewaySession({
      role: "codex",
      token: TEST_IDS.bots.codex.token,
      hasMessageContentIntent: false,
      createWebSocket: () => faultySock.ws,
      onReady: async () => {
        throw new Error(`async ready fail ${TEST_IDS.bots.codex.token}`);
      },
      onMessageCreate: () => {
        msgToggle += 1;
        if (msgToggle === 1) throw new Error("sync message fail");
        return Promise.reject(new Error("async message fail"));
      },
      onInteractionCreate: async () => {
        throw new Error("async interaction fail");
      },
      onDisconnect: () => {
        throw new Error("sync disconnect fail");
      },
      onBotError: (fault) => {
        faults.push(fault);
      }
    });
    sessionsToStop.push(faultySession);

    const healthySession = new DiscordGatewaySession({
      role: "antigravity",
      token: TEST_IDS.bots.antigravity.token,
      hasMessageContentIntent: false,
      createWebSocket: () => healthySock.ws,
      onMessageCreate: (ev) => {
        healthyReceived.push(ev.message.content);
      }
    });
    sessionsToStop.push(healthySession);

    faultySession.start();
    healthySession.start();

    // Trigger sync + async rejections across all callbacks, socket error, and fatal 4004 close
    faultySock.emit("message", { data: JSON.stringify({ op: 0, s: 1, t: "READY", d: {} }) });
    faultySock.emit("message", {
      data: JSON.stringify({
        op: 0,
        s: 2,
        t: "MESSAGE_CREATE",
        d: { id: "1", channel_id: "c1", content: "m1", author: { id: "u1", username: "U" } }
      })
    });
    faultySock.emit("message", {
      data: JSON.stringify({
        op: 0,
        s: 3,
        t: "MESSAGE_CREATE",
        d: { id: "2", channel_id: "c1", content: "m2", author: { id: "u1", username: "U" } }
      })
    });
    faultySock.emit("message", {
      data: JSON.stringify({
        op: 0,
        s: 4,
        t: "INTERACTION_CREATE",
        d: {
          type: 2,
          id: "ix-1",
          token: "tok-1",
          guild_id: TEST_IDS.guildId,
          channel_id: TEST_IDS.parentChannelId,
          member: { user: { id: TEST_IDS.ownerDiscordUserId } },
          data: { name: "status", options: [] }
        }
      })
    });
    faultySock.emit("error", new Error("ws socket blip"));
    faultySock.emit("close", { code: 4004, reason: "Authentication failed" });

    // Healthy sibling bot continues receiving messages without impact
    healthySock.emit("message", {
      data: JSON.stringify({
        op: 0,
        s: 1,
        t: "MESSAGE_CREATE",
        d: {
          id: "10",
          channel_id: "c1",
          content: "healthy-bot-still-alive",
          author: { id: "u1", username: "U" }
        }
      })
    });

    await faultySession.flushCallbacks();
    await healthySession.flushCallbacks();

    expect(healthyReceived).toEqual(["healthy-bot-still-alive"]);
    const sources = faults.map((f) => f.source);
    expect(sources).toContain("callback_ready");
    expect(sources).toContain("callback_message");
    expect(sources).toContain("callback_interaction");
    expect(sources).toContain("gateway_socket");
    expect(sources).toContain("gateway_close");
    expect(sources).toContain("callback_disconnect");
    expect(faults.some((f) => f.source === "gateway_close" && f.fatal === true)).toBe(true);
    // Secret token MUST be redacted in recorded faults!
    expect(JSON.stringify(faults)).not.toContain(TEST_IDS.bots.codex.token);
  });

  it("P1-06: isolates sync & async rejections and SocketError/Error/Closed/connect-failure in DiscordGatewaySession (@discordjs/ws createWebSocketManager path)", async () => {
    const faults: DiscordBotFaultEvent[] = [];
    const manager = new MockGatewayManager();
    let msgCount = 0;

    const session = new DiscordGatewaySession({
      role: "paperclip",
      token: TEST_IDS.bots.paperclip.token,
      hasMessageContentIntent: true,
      createWebSocketManager: () => manager,
      onReady: () => {
        throw new Error("sync ready boom");
      },
      onMessageCreate: async () => {
        msgCount += 1;
        throw new Error(`async msg boom #${msgCount}`);
      },
      onInteractionCreate: () => {
        throw new Error("sync ix boom");
      },
      onDisconnect: async () => {
        throw new Error("async disconnect boom");
      },
      onBotError: (fault) => {
        faults.push(fault);
      }
    });
    sessionsToStop.push(session);
    session.start();

    manager.emit(WebSocketShardEvents.Ready);
    manager.emit(WebSocketShardEvents.Dispatch, {
      t: "MESSAGE_CREATE",
      d: { id: "100", channel_id: "c1", content: "hello", author: { id: "u1", username: "Owner" } }
    });
    manager.emit(WebSocketShardEvents.Dispatch, {
      t: "INTERACTION_CREATE",
      d: {
        type: 2,
        id: "ix-ws-1",
        token: "tok-ws",
        guild_id: TEST_IDS.guildId,
        channel_id: TEST_IDS.parentChannelId,
        member: { user: { id: TEST_IDS.ownerDiscordUserId } },
        data: { name: "status", options: [] }
      }
    });
    manager.emit(WebSocketShardEvents.SocketError, new Error("socket reset"));
    manager.emit(WebSocketShardEvents.Error, new Error("Authentication failed"));
    manager.emit(WebSocketShardEvents.Closed, 4004);

    await session.flushCallbacks();

    const sources = faults.map((f) => f.source);
    expect(sources).toContain("callback_ready");
    expect(sources).toContain("callback_message");
    expect(sources).toContain("callback_interaction");
    expect(sources).toContain("gateway_socket");
    expect(sources).toContain("gateway_error");
    expect(sources).toContain("gateway_close");
    expect(sources).toContain("callback_disconnect");
    expect(faults.some((f) => f.source === "gateway_close" && f.fatal === true)).toBe(true);
    expect(faults.some((f) => f.source === "gateway_error" && f.fatal === true)).toBe(true);

    // Also verify async manager.connect() rejection is caught cleanly without unhandledRejection!
    const connectFailManager = new MockGatewayManager();
    connectFailManager.connectError = new Error("Gateway DNS lookup EAI_AGAIN");
    const connectFaults: DiscordBotFaultEvent[] = [];
    const connectFailSession = new DiscordGatewaySession({
      role: "codex",
      token: TEST_IDS.bots.codex.token,
      hasMessageContentIntent: false,
      reconnectBaseDelayMs: 60_000,
      createWebSocketManager: () => connectFailManager,
      onDisconnect: async () => {
        throw new Error("disconnect handler rejected too");
      },
      onBotError: (f) => {
        connectFaults.push(f);
      }
    });
    sessionsToStop.push(connectFailSession);
    connectFailSession.start();
    await new Promise((resolve) => setTimeout(resolve, 15));
    await connectFailSession.flushCallbacks();

    expect(connectFaults.some((f) => f.source === "gateway_connect")).toBe(true);
    expect(connectFaults.some((f) => f.source === "callback_disconnect")).toBe(true);
  });

  it("P1-06: verifyBotIdentitiesResilient rejects hard-fatal identity conflicts & Paperclip Bot failures (duplicate token/botUserId/appId/agentId, mismatched /users/@me, non-bot token, Paperclip 503/401)", async () => {
    const baseCfg = createTestConfig();
    const baseTokens = createTestBotTokens();

    // 1. Duplicate token
    await expect(
      verifyBotIdentitiesResilient(
        new FakeDiscordPlatform({ config: baseCfg }),
        baseCfg,
        createTestBotTokens({ antigravity: TEST_IDS.bots.codex.token })
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "identity_mismatch"
    );

    // 2. Duplicate botUserId
    const dupUserCfg = createTestConfig();
    dupUserCfg.bots.antigravity.botUserId = dupUserCfg.bots.codex.botUserId;
    await expect(
      verifyBotIdentitiesResilient(
        new FakeDiscordPlatform({ config: dupUserCfg }),
        dupUserCfg,
        baseTokens
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "identity_mismatch"
    );

    // 3. Duplicate applicationId
    const dupAppCfg = createTestConfig();
    dupAppCfg.bots.antigravity.applicationId = dupAppCfg.bots.codex.applicationId;
    await expect(
      verifyBotIdentitiesResilient(
        new FakeDiscordPlatform({ config: dupAppCfg }),
        dupAppCfg,
        baseTokens
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "identity_mismatch"
    );

    // 4. Duplicate paperclipAgentId
    const dupAgentCfg = createTestConfig();
    dupAgentCfg.bots.antigravity.paperclipAgentId = dupAgentCfg.bots.codex.paperclipAgentId;
    await expect(
      verifyBotIdentitiesResilient(
        new FakeDiscordPlatform({ config: dupAgentCfg }),
        dupAgentCfg,
        baseTokens
      )
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "identity_mismatch"
    );

    // 5. Mismatched live /users/@me.id
    const mismatchDiscord = new FakeDiscordPlatform({
      config: baseCfg,
      tokenIdentities: {
        [TEST_IDS.bots.codex.token]: {
          user: { id: "5999999999999999999", username: "WrongCodex", bot: true },
          application: { id: TEST_IDS.bots.codex.appId, name: "Codex" }
        }
      }
    });
    await expect(
      verifyBotIdentitiesResilient(mismatchDiscord, baseCfg, baseTokens)
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "identity_mismatch"
    );

    // 6. Non-bot user token (`bot: false`)
    const nonBotDiscord = new FakeDiscordPlatform({
      config: baseCfg,
      tokenIdentities: {
        [TEST_IDS.bots.codex.token]: {
          user: { id: TEST_IDS.bots.codex.userId, username: "HumanUser", bot: false },
          application: { id: TEST_IDS.bots.codex.appId, name: "Codex" }
        }
      }
    });
    await expect(
      verifyBotIdentitiesResilient(nonBotDiscord, baseCfg, baseTokens)
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "identity_mismatch"
    );

    // 7a. Paperclip management bot fails verification with 503 -> MUST throw (hard fatal!)
    const paperclip503State: MockRestServerState = {
      verifyOverrideByRole: { paperclip: { status: 503, body: { message: "Service Unavailable" } } },
      postOverrideByRole: {},
      messagesByChannel: new Map(),
      registeredCommandsCount: 0
    };
    const paperclip503Client = new DiscordMultiBotClient({
      config: baseCfg,
      tokens: baseTokens,
      fetchImpl: createMockDiscordRestFetch(paperclip503State)
    });
    clientsToDispose.push(paperclip503Client);
    await expect(
      verifyBotIdentitiesResilient(paperclip503Client, baseCfg, baseTokens)
    ).rejects.toThrow(/503/);

    // 7b. Paperclip management bot fails verification with 401 -> MUST throw (hard fatal!)
    const paperclip401State: MockRestServerState = {
      verifyOverrideByRole: { paperclip: { status: 401, body: { message: "Unauthorized" } } },
      postOverrideByRole: {},
      messagesByChannel: new Map(),
      registeredCommandsCount: 0
    };
    const paperclip401Client = new DiscordMultiBotClient({
      config: baseCfg,
      tokens: baseTokens,
      fetchImpl: createMockDiscordRestFetch(paperclip401State)
    });
    clientsToDispose.push(paperclip401Client);
    await expect(
      verifyBotIdentitiesResilient(paperclip401Client, baseCfg, baseTokens)
    ).rejects.toThrow(/401/);

    // 7c. runCliStart also refuses startup cleanly (no dangling supervisor) when Paperclip fails or tokens duplicate!
    const failStore = new StateStore(":memory:");
    storesToClose.push(failStore);
    const failPaperclip = new FakePaperclipServer();
    const failCoord = new TeamCoordinator({
      config: baseCfg,
      paperclip: failPaperclip,
      discord: paperclip503Client,
      store: failStore,
      env: createTestEnv()
    });
    await expect(
      runCliStart({
        config: baseCfg,
        env: createTestEnv(),
        tokens: baseTokens,
        discord: paperclip503Client,
        coordinator: failCoord,
        store: failStore,
        disablePollTimer: true,
        logger: { log: () => {}, error: () => {} }
      })
    ).rejects.toThrow(/503/);
  });

  it("P1-06: Codex failing startup with 503 (disconnected) OR 401 (attention) isolates gracefully, Paperclip alerts Discord, Antigravity+Paperclip keep serving, Codex outbox queues without impersonation, and retryDegradedBot('codex') recovers cleanly", async () => {
    for (const failureCase of [
      { status: 503, expectedState: "disconnected" as const },
      { status: 401, expectedState: "attention" as const }
    ]) {
      const clock = createVirtualClock("2026-12-25T16:00:00.000Z");
      const config = createTestConfig();
      const env = createTestEnv();
      const tokens = createTestBotTokens();
      const restState: MockRestServerState = {
        verifyOverrideByRole: {
          codex: { status: failureCase.status, body: { message: `Codex HTTP ${failureCase.status}` } }
        },
        postOverrideByRole: {},
        messagesByChannel: new Map([[TEST_IDS.parentChannelId, []]]),
        registeredCommandsCount: 0
      };

      const discord = new DiscordMultiBotClient({
        config,
        tokens,
        fetchImpl: createMockDiscordRestFetch(restState)
      });
      clientsToDispose.push(discord);
      const fakePaperclip = new FakePaperclipServer({ now: clock.now });
      const store = new StateStore(":memory:");
      storesToClose.push(store);
      const coordinator = new TeamCoordinator({
        config,
        paperclip: fakePaperclip,
        discord,
        store,
        env,
        now: clock.now
      });

      const createdSessions: BotRole[] = [];
      const silentLogger = { log: () => {}, error: () => {} };

      const running = await runCliStart({
        config,
        env,
        tokens,
        discord,
        coordinator,
        store,
        disablePollTimer: true,
        recoveryBaseDelayMs: 60_000,
        logger: silentLogger,
        createGatewaySession: (opts) => {
          createdSessions.push(opts.role);
          return new DiscordGatewaySession({
            ...opts,
            createWebSocketManager: () => new MockGatewayManager()
          });
        }
      });
      supervisorsToStop.push(running.supervisor);

      // Startup succeeded with Codex isolated & healthy bots active!
      expect(running.startResult.degradedRoles).toEqual(["codex"]);
      expect(running.startResult.activeSessionRoles.sort()).toEqual(["antigravity", "paperclip"]);
      expect(discord.getBotStatus("codex").state).toBe(failureCase.expectedState);
      expect(discord.getBotStatus("paperclip").state).toBe("online");
      expect(discord.getBotStatus("antigravity").state).toBe("online");
      expect(createdSessions.sort()).toEqual(["antigravity", "paperclip"]);

      // Credential failures notify immediately, transient failures wait for recovery.
      const parentAlerts = restState.messagesByChannel.get(TEST_IDS.parentChannelId) ?? [];
      expect(
        parentAlerts.some(
          (m) =>
            m.authorId === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("Bot `codex` 已断线") &&
            m.content.includes("禁止其他 Bot 冒名代发")
        )
      ).toBe(failureCase.expectedState === "attention");

      // Antigravity + Paperclip keep serving normally while Codex stays queued without impersonation!
      const task = await coordinator.handleInteraction({
        kind: "command",
        interactionId: `ix-p1-06-deg-${failureCase.status}`,
        interactionToken: "tok-deg",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "discuss", request: "Serve while codex degraded" }
      });
      expect(task.ok).toBe(true);

      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Antigravity works normally while Codex is degraded",
        authorAgentId: TEST_IDS.bots.antigravity.agentId
      });
      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Codex message stays queued without impersonation",
        authorAgentId: TEST_IDS.bots.codex.agentId
      });

      await coordinator.syncAllThreads();
      const drainWhileDegraded = await coordinator.drainOutbox();
      expect(drainWhileDegraded.sent).toBe(1);
      expect(drainWhileDegraded.skippedBotOffline).toBe(1);

      const threadMsgsBeforeRecovery = restState.messagesByChannel.get(task.threadId!) ?? [];
      expect(
        threadMsgsBeforeRecovery.some(
          (m) =>
            m.authorId === TEST_IDS.bots.antigravity.userId &&
            m.content.includes("Antigravity works normally")
        )
      ).toBe(true);
      expect(
        threadMsgsBeforeRecovery.some((m) =>
          m.content.includes("Codex message stays queued without impersonation")
        )
      ).toBe(false);

      // Once Codex becomes healthy again, retryDegradedBot("codex") recovers cleanly and drains Codex's outbox under real Codex Bot User ID!
      delete restState.verifyOverrideByRole.codex;
      const recovery = await running.supervisor.retryDegradedBot("codex");
      expect(recovery).toEqual({ recovered: true, state: "online" });
      expect(discord.getBotStatus("codex").state).toBe("online");
      expect(running.supervisor.getSession("codex")).toBeDefined();

      const threadMsgsAfterRecovery = restState.messagesByChannel.get(task.threadId!) ?? [];
      const codexMsg = threadMsgsAfterRecovery.find((m) =>
        m.content.includes("Codex message stays queued without impersonation")
      );
      expect(codexMsg).toBeDefined();
      expect(codexMsg!.authorId).toBe(TEST_IDS.bots.codex.userId);

      await running.stop();
    }
  });

  it("P1-06: runtime single-bot Gateway 4004 close AND runtime REST 401 fault isolate ONLY that bot and schedule backoff recovery without killing supervisor", async () => {
    // Sub-case A: Runtime Gateway 4004 fatal close on Codex
    {
      const clock = createVirtualClock("2026-12-25T16:30:00.000Z");
      const config = createTestConfig();
      const env = createTestEnv();
      const tokens = createTestBotTokens();
      const restState: MockRestServerState = {
        verifyOverrideByRole: {},
        postOverrideByRole: {},
        messagesByChannel: new Map([[TEST_IDS.parentChannelId, []]]),
        registeredCommandsCount: 0
      };
      const discord = new DiscordMultiBotClient({
        config,
        tokens,
        fetchImpl: createMockDiscordRestFetch(restState)
      });
      clientsToDispose.push(discord);
      const fakePaperclip = new FakePaperclipServer({ now: clock.now });
      const store = new StateStore(":memory:");
      storesToClose.push(store);
      const coordinator = new TeamCoordinator({
        config,
        paperclip: fakePaperclip,
        discord,
        store,
        env,
        now: clock.now
      });

      const managersByRole = new Map<BotRole, MockGatewayManager>();
      const running = await runCliStart({
        config,
        env,
        tokens,
        discord,
        coordinator,
        store,
        disablePollTimer: true,
        recoveryBaseDelayMs: 60_000,
        logger: { log: () => {}, error: () => {} },
        createGatewaySession: (opts) => {
          const mgr = new MockGatewayManager();
          managersByRole.set(opts.role, mgr);
          return new DiscordGatewaySession({
            ...opts,
            createWebSocketManager: () => mgr
          });
        }
      });
      supervisorsToStop.push(running.supervisor);

      // Emit fatal Gateway close 4004 on Codex ONLY
      managersByRole.get("codex")!.emit(WebSocketShardEvents.Closed, 4004);
      await running.supervisor.flushPendingCallbacks();

      // ONLY Codex is isolated into attention, session removed, recovery scheduled; Paperclip & Antigravity stay online!
      expect(discord.getBotStatus("codex").state).toBe("attention");
      expect(running.supervisor.getSession("codex")).toBeUndefined();
      expect(running.supervisor.getRecoveryAttemptCount("codex")).toBeGreaterThanOrEqual(1);
      expect(discord.getBotStatus("paperclip").state).toBe("online");
      expect(discord.getBotStatus("antigravity").state).toBe("online");
      expect(running.supervisor.getSession("paperclip")).toBeDefined();
      expect(running.supervisor.getSession("antigravity")).toBeDefined();

      // Paperclip posted disconnect alert to Discord strictly ONCE (no duplicate alert from fatal Closed(4004))
      const alerts = restState.messagesByChannel.get(TEST_IDS.parentChannelId) ?? [];
      const codexDisconnectAlerts = alerts.filter(
        (m) =>
          m.authorId === TEST_IDS.bots.paperclip.userId &&
          m.content.includes("Bot `codex` 已断线")
      );
      expect(codexDisconnectAlerts).toHaveLength(1);
      const alertCountBeforeStop = alerts.length;

      // Clean shutdown (whose MockGatewayManager.destroy() emits Closed(1000) like real @discordjs/ws)
      // MUST emit 0 additional disconnect alerts!
      await running.stop();
      expect((restState.messagesByChannel.get(TEST_IDS.parentChannelId) ?? []).length).toBe(
        alertCountBeforeStop
      );
    }

    // Sub-case B: Runtime REST 401 on Codex during runPollTick()
    {
      const clock = createVirtualClock("2026-12-25T16:45:00.000Z");
      const config = createTestConfig();
      const env = createTestEnv();
      const tokens = createTestBotTokens();
      const restState: MockRestServerState = {
        verifyOverrideByRole: {},
        postOverrideByRole: {},
        messagesByChannel: new Map([[TEST_IDS.parentChannelId, []]]),
        registeredCommandsCount: 0
      };
      const discord = new DiscordMultiBotClient({
        config,
        tokens,
        fetchImpl: createMockDiscordRestFetch(restState)
      });
      clientsToDispose.push(discord);
      const fakePaperclip = new FakePaperclipServer({ now: clock.now });
      const store = new StateStore(":memory:");
      storesToClose.push(store);
      const coordinator = new TeamCoordinator({
        config,
        paperclip: fakePaperclip,
        discord,
        store,
        env,
        now: clock.now
      });

      const running = await runCliStart({
        config,
        env,
        tokens,
        discord,
        coordinator,
        store,
        disablePollTimer: true,
        recoveryBaseDelayMs: 60_000,
        logger: { log: () => {}, error: () => {} },
        createGatewaySession: (opts) =>
          new DiscordGatewaySession({
            ...opts,
            createWebSocketManager: () => new MockGatewayManager()
          })
      });
      supervisorsToStop.push(running.supervisor);

      const task = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-p1-06-rest401",
        interactionToken: "tok-r401",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "discuss", request: "Runtime REST 401 isolation" }
      });

      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Codex triggers runtime REST 401",
        authorAgentId: TEST_IDS.bots.codex.agentId
      });
      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Antigravity delivers cleanly despite Codex REST 401",
        authorAgentId: TEST_IDS.bots.antigravity.agentId
      });

      // Inject runtime REST 401 ONLY on Codex POST /messages
      restState.postOverrideByRole.codex = {
        status: 401,
        body: { message: "401: Unauthorized" }
      };

      await running.supervisor.runPollTick();
      await running.supervisor.flushPendingCallbacks();

      // Codex isolated to attention + session stopped + recovery scheduled; Antigravity delivered cleanly!
      expect(discord.getBotStatus("codex").state).toBe("attention");
      expect(running.supervisor.getSession("codex")).toBeUndefined();
      expect(running.supervisor.getRecoveryAttemptCount("codex")).toBeGreaterThanOrEqual(1);
      expect(discord.getBotStatus("antigravity").state).toBe("online");
      expect(discord.getBotStatus("paperclip").state).toBe("online");
      expect(running.supervisor.getSession("antigravity")).toBeDefined();

      // Triggering Codex outbox row MUST remain pending (0 dead_letter!) so recovery delivers it under Codex ID
      const outboxBeforeRecovery = store.listOutboxForThread(task.threadId!);
      expect(outboxBeforeRecovery.filter((r) => r.status === "dead_letter")).toHaveLength(0);
      const codexPendingRow = outboxBeforeRecovery.find(
        (r) => r.botRole === "codex" && r.payloadText.includes("Codex triggers runtime REST 401")
      );
      expect(codexPendingRow?.status).toBe("pending");

      const threadMsgs = restState.messagesByChannel.get(task.threadId!) ?? [];
      expect(
        threadMsgs.some(
          (m) =>
            m.authorId === TEST_IDS.bots.antigravity.userId &&
            m.content.includes("Antigravity delivers cleanly")
        )
      ).toBe(true);
      expect(
        (restState.messagesByChannel.get(TEST_IDS.parentChannelId) ?? []).some(
          (m) =>
            m.authorId === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("Bot `codex` 已断线")
        )
      ).toBe(true);
      expect(
        threadMsgs.some((m) => m.content.includes("Codex triggers runtime REST 401"))
      ).toBe(false);

      // Clear runtime REST 401 fault -> retryDegradedBot("codex") recovers & delivers triggering message under Codex's real ID!
      delete restState.postOverrideByRole.codex;
      const recovered = await running.supervisor.retryDegradedBot("codex");
      expect(recovered).toEqual({ recovered: true, state: "online" });
      expect(discord.getBotStatus("codex").state).toBe("online");

      const threadMsgsAfterRecovery = restState.messagesByChannel.get(task.threadId!) ?? [];
      const deliveredCodexMsg = threadMsgsAfterRecovery.find((m) =>
        m.content.includes("Codex triggers runtime REST 401")
      );
      expect(deliveredCodexMsg).toBeDefined();
      expect(deliveredCodexMsg!.authorId).toBe(TEST_IDS.bots.codex.userId);
      expect(
        store.listOutboxForThread(task.threadId!).filter((r) => r.status === "dead_letter")
      ).toHaveLength(0);

      await running.stop();
    }
  });

  it("R2-06: Paperclip management bot runtime transient disconnect (Closed(1006) + network 503) degrades cleanly, preserves healthy agent bots, and recovers via bounded backoff", async () => {
    const clock = createVirtualClock("2026-12-25T17:00:00.000Z");
    const config = createTestConfig();
    const env = createTestEnv();
    const tokens = createTestBotTokens();
    const restState: MockRestServerState = {
      verifyOverrideByRole: {},
      postOverrideByRole: {},
      messagesByChannel: new Map([[TEST_IDS.parentChannelId, []]]),
      registeredCommandsCount: 0,
      verifyCountsByRole: {},
      interactionCallbacks: [],
      interactionEdits: []
    };

    const discord = new DiscordMultiBotClient({
      config,
      tokens,
      fetchImpl: createMockDiscordRestFetch(restState)
    });
    clientsToDispose.push(discord);
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env,
      now: clock.now
    });

    const managersByRole = new Map<BotRole, MockGatewayManager[]>();
    const logs: string[] = [];
    const running = await runCliStart({
      config,
      env,
      tokens,
      discord,
      coordinator,
      store,
      disablePollTimer: true,
      recoveryBaseDelayMs: 30,
      recoveryMaxDelayMs: 60,
      logger: {
        log: (m) => logs.push(m),
        error: (m) => logs.push(m)
      },
      createGatewaySession: (opts) => {
        const mgr = new MockGatewayManager();
        const list = managersByRole.get(opts.role) ?? [];
        list.push(mgr);
        managersByRole.set(opts.role, list);
        return new DiscordGatewaySession({
          ...opts,
          reconnectBaseDelayMs: 60_000,
          createWebSocketManager: () => mgr
        });
      }
    });
    supervisorsToStop.push(running.supervisor);

    expect(running.supervisor.getManagementHealth()).toMatchObject({
      degraded: false,
      status: "online",
      authFailed: false,
      reconnectSuppressed: false
    });

    // Create an active task before transient Paperclip outage
    const task = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r2-06-transient",
      interactionToken: "tok-r2-06-trans",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Transient Paperclip outage test" }
    });
    expect(task.ok).toBe(true);
    expect(restState.interactionEdits!.some((e) => e.interactionToken === "tok-r2-06-trans")).toBe(
      true
    );

    // Inject transient network 503 on Paperclip verify AND emit Gateway Closed(1006)
    restState.verifyOverrideByRole.paperclip = {
      status: 503,
      body: { message: "503 Service Unavailable" }
    };
    const initialPaperclipMgr = managersByRole.get("paperclip")![0]!;
    initialPaperclipMgr.emit(WebSocketShardEvents.Closed, 1006);
    await running.supervisor.flushPendingCallbacks();

    expect(running.supervisor.getManagementHealth()).toMatchObject({
      degraded: true,
      status: "disconnected",
      authFailed: false,
      reconnectSuppressed: false
    });
    expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(true);

    // Healthy agent bots stay online & keep delivering to Discord while Paperclip is transiently down!
    expect(discord.getBotStatus("codex").state).toBe("online");
    expect(discord.getBotStatus("antigravity").state).toBe("online");
    expect(running.supervisor.getSession("codex")).toBeDefined();
    expect(running.supervisor.getSession("antigravity")).toBeDefined();

    fakePaperclip.addServerComment(task.issueId!, {
      body: "[share] Codex keeps working while Paperclip transiently disconnected",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    fakePaperclip.addServerComment(task.issueId!, {
      body: "[share] Antigravity keeps working while Paperclip transiently disconnected",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    await coordinator.syncAllThreads();
    const drainDuringOutage = await coordinator.drainOutbox();
    expect(drainDuringOutage.sent).toBe(2);

    const threadMsgsDuringOutage = restState.messagesByChannel.get(task.threadId!) ?? [];
    expect(
      threadMsgsDuringOutage.some(
        (m) =>
          m.authorId === TEST_IDS.bots.codex.userId &&
          m.content.includes("Codex keeps working")
      )
    ).toBe(true);
    expect(
      threadMsgsDuringOutage.some(
        (m) =>
          m.authorId === TEST_IDS.bots.antigravity.userId &&
          m.content.includes("Antigravity keeps working")
      )
    ).toBe(true);

    // Explicit retry while 503 persists stays disconnected (NOT attention/suppressed) and keeps backoff active
    const retryWhile503 = await running.supervisor.retryDegradedBot("paperclip");
    expect(retryWhile503.recovered).toBe(false);
    expect(retryWhile503.state).toBe("disconnected");
    expect(running.supervisor.getManagementHealth()).toMatchObject({
      degraded: true,
      status: "disconnected",
      authFailed: false,
      reconnectSuppressed: false
    });
    expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(true);

    // Seed a missed human thread reply while Paperclip was disconnected
    const missedHumanMsgId = "950000000000000001";
    const threadList = restState.messagesByChannel.get(task.threadId!) ?? [];
    threadList.push({
      id: missedHumanMsgId,
      content: "Missed human note during transient Paperclip outage",
      authorId: TEST_IDS.ownerDiscordUserId,
      authorBot: false,
      authorUsername: "Owner"
    });
    restState.messagesByChannel.set(task.threadId!, threadList);

    // Clear 503 -> bounded backoff timer recovers Paperclip automatically!
    delete restState.verifyOverrideByRole.paperclip;
    const deadline = Date.now() + 2000;
    while (running.supervisor.getManagementHealth().degraded && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
    }
    await running.supervisor.flushPendingCallbacks();

    expect(running.supervisor.getManagementHealth()).toMatchObject({
      degraded: false,
      status: "online",
      authFailed: false,
      reconnectSuppressed: false
    });
    expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(false);
    expect(managersByRole.get("paperclip")!.length).toBeGreaterThanOrEqual(2);

    // Missed human thread message was automatically backfilled into Paperclip on reconnect!
    const commentsAfterRecovery = await fakePaperclip.listComments(task.issueId!);
    expect(
      commentsAfterRecovery.some((c) =>
        c.body.includes("Missed human note during transient Paperclip outage")
      )
    ).toBe(true);

    const audits = store.listAuditLogs({ limit: 50 });
    expect(audits.some((a) => a.action === "management_bot_degraded")).toBe(true);
    expect(audits.some((a) => a.action === "management_bot_recovered")).toBe(true);
    expect(logs.join("\n")).not.toContain(TEST_IDS.bots.paperclip.token);

    await running.stop();
  });

  it("R2-06: Paperclip management bot runtime fatal Gateway close (4004 / 4014) AND runtime REST 401 suppress infinite reconnect, preserve healthy agent bots, reject bad/duplicate/mismatched tokens, and recover via recoverManagementBot()", async () => {
    const rotatedToken = "dummy-paperclip-rotated-token-2026";
    const badRevokedToken = "dummy-paperclip-revoked-token-999";
    const mismatchedIdentityToken = "dummy-paperclip-wrong-identity-token-888";

    // --- Sub-case 1: Fatal Gateway Close 4004 -> suppress auto-reconnect -> reject invalid tokens -> recover with rotated token ---
    {
      const clock = createVirtualClock("2026-12-25T17:15:00.000Z");
      const config = createTestConfig();
      const env = createTestEnv();
      const tokens = createTestBotTokens();
      const restState: MockRestServerState = {
        verifyOverrideByRole: {},
        postOverrideByRole: {},
        messagesByChannel: new Map([[TEST_IDS.parentChannelId, []]]),
        registeredCommandsCount: 0,
        revokedTokens: new Set<string>(),
        extraTokens: new Map([
          [
            `Bot ${rotatedToken}`,
            {
              role: "paperclip",
              userId: TEST_IDS.bots.paperclip.userId,
              appId: TEST_IDS.bots.paperclip.appId,
              bot: true
            }
          ],
          [
            `Bot ${mismatchedIdentityToken}`,
            {
              role: "paperclip",
              userId: "5999999999999999888",
              appId: TEST_IDS.bots.paperclip.appId,
              bot: true
            }
          ]
        ]),
        verifyCountsByRole: {},
        interactionCallbacks: [],
        interactionEdits: []
      };

      const discord = new DiscordMultiBotClient({
        config,
        tokens,
        fetchImpl: createMockDiscordRestFetch(restState)
      });
      clientsToDispose.push(discord);
      const fakePaperclip = new FakePaperclipServer({ now: clock.now });
      const store = new StateStore(":memory:");
      storesToClose.push(store);
      const coordinator = new TeamCoordinator({
        config,
        paperclip: fakePaperclip,
        discord,
        store,
        env,
        now: clock.now
      });

      const managersByRole = new Map<BotRole, MockGatewayManager[]>();
      const sessionTokensByRole = new Map<BotRole, string[]>();
      const logs: string[] = [];

      const running = await runCliStart({
        config,
        env,
        tokens,
        discord,
        coordinator,
        store,
        disablePollTimer: true,
        recoveryBaseDelayMs: 20,
        recoveryMaxDelayMs: 40,
        logger: {
          log: (m) => logs.push(m),
          error: (m) => logs.push(m)
        },
        createGatewaySession: (opts) => {
          const mgr = new MockGatewayManager();
          const list = managersByRole.get(opts.role) ?? [];
          list.push(mgr);
          managersByRole.set(opts.role, list);
          const tokList = sessionTokensByRole.get(opts.role) ?? [];
          tokList.push(opts.token);
          sessionTokensByRole.set(opts.role, tokList);
          return new DiscordGatewaySession({
            ...opts,
            reconnectBaseDelayMs: 60_000,
            createWebSocketManager: () => mgr
          });
        }
      });
      supervisorsToStop.push(running.supervisor);

      const task = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-r2-06-4004",
        interactionToken: "tok-r2-06-4004",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "discuss", request: "Fatal 4004 management recovery test" }
      });
      expect(task.ok).toBe(true);

      // Revoke old Paperclip token and emit fatal Gateway close 4004
      restState.revokedTokens!.add(TEST_IDS.bots.paperclip.token);
      const verifyCountBefore4004 = restState.verifyCountsByRole!.paperclip ?? 0;
      managersByRole.get("paperclip")![0]!.emit(WebSocketShardEvents.Closed, 4004);
      await running.supervisor.flushPendingCallbacks();

      // Management health MUST report attention + authFailed + reconnectSuppressed, with ZERO pending auto-recovery!
      expect(running.supervisor.getManagementHealth()).toMatchObject({
        degraded: true,
        status: "attention",
        authFailed: true,
        reconnectSuppressed: true
      });
      expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(false);
      expect(running.supervisor.getSession("paperclip")).toBeUndefined();

      // Wait > 3x recoveryBaseDelayMs and confirm NO background reconnect loop fires!
      await new Promise((resolve) => setTimeout(resolve, 75));
      expect(restState.verifyCountsByRole!.paperclip ?? 0).toBe(verifyCountBefore4004);
      expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(false);

      // Healthy agent bots stay online and continue serving unaffected!
      expect(discord.getBotStatus("codex").state).toBe("online");
      expect(discord.getBotStatus("antigravity").state).toBe("online");
      expect(running.supervisor.getSession("codex")).toBeDefined();
      expect(running.supervisor.getSession("antigravity")).toBeDefined();

      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Codex healthy during Paperclip 4004 auth failure",
        authorAgentId: TEST_IDS.bots.codex.agentId
      });
      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Paperclip system summary queued while auth failed",
        authorAgentId: null,
        authorType: "system"
      });
      await coordinator.syncAllThreads();
      const drainWhileAuthFailed = await coordinator.drainOutbox();
      expect(drainWhileAuthFailed.sent).toBe(1);
      expect(drainWhileAuthFailed.skippedBotOffline).toBe(1);

      const threadMsgsBeforeRecover = restState.messagesByChannel.get(task.threadId!) ?? [];
      expect(
        threadMsgsBeforeRecover.some(
          (m) =>
            m.authorId === TEST_IDS.bots.codex.userId &&
            m.content.includes("Codex healthy during Paperclip 4004")
        )
      ).toBe(true);
      expect(
        threadMsgsBeforeRecover.some((m) =>
          m.content.includes("Paperclip system summary queued while auth failed")
        )
      ).toBe(false);

      // Retrying with empty / duplicate / invalid-revoked / mismatched-identity tokens MUST all fail
      // AND MUST keep auto-reconnect strictly suppressed!
      for (const badAttempt of [
        "",
        TEST_IDS.bots.codex.token,
        badRevokedToken,
        mismatchedIdentityToken
      ]) {
        const res = await running.supervisor.recoverManagementBot({ token: badAttempt });
        expect(res.recovered).toBe(false);
        expect(res.state).toBe("attention");
        expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(false);
        expect(running.supervisor.getManagementHealth()).toMatchObject({
          degraded: true,
          status: "attention",
          authFailed: true,
          reconnectSuppressed: true
        });
        expect(running.supervisor.getSession("paperclip")).toBeUndefined();
      }

      // Seed a missed human message while Paperclip was down
      const missedId = "950000000000000101";
      threadMsgsBeforeRecover.push({
        id: missedId,
        content: "Human instruction posted while Paperclip auth was broken",
        authorId: TEST_IDS.ownerDiscordUserId,
        authorBot: false,
        authorUsername: "Owner"
      });
      restState.messagesByChannel.set(task.threadId!, threadMsgsBeforeRecover);

      // Controlled recovery with valid rotated token -> re-verifies identity, restarts Gateway,
      // clears degraded state, backfills missed human message, and drains queued Paperclip outbox!
      const recovered = await running.supervisor.recoverManagementBot({ token: rotatedToken });
      expect(recovered).toEqual({ recovered: true, state: "online" });
      expect(running.supervisor.getManagementHealth()).toMatchObject({
        degraded: false,
        status: "online",
        authFailed: false,
        reconnectSuppressed: false
      });
      expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(false);
      expect(running.supervisor.getSession("paperclip")).toBeDefined();
      expect(sessionTokensByRole.get("paperclip")!.at(-1)).toBe(rotatedToken);

      // Missed human message backfilled into Paperclip!
      const recoveredComments = await fakePaperclip.listComments(task.issueId!);
      expect(
        recoveredComments.some((c) =>
          c.body.includes("Human instruction posted while Paperclip auth was broken")
        )
      ).toBe(true);

      // Queued Paperclip system message drained to Discord under Paperclip's real Bot User ID!
      const threadMsgsAfterRecover = restState.messagesByChannel.get(task.threadId!) ?? [];
      expect(
        threadMsgsAfterRecover.some(
          (m) =>
            m.authorId === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("Paperclip system summary queued while auth failed")
        )
      ).toBe(true);

      const audits = store.listAuditLogs({ limit: 50 });
      expect(audits.some((a) => a.action === "management_bot_auth_failed")).toBe(true);
      const recoveredAudit = audits.find((a) => a.action === "management_bot_recovered");
      expect(recoveredAudit).toBeDefined();
      expect(recoveredAudit!.outcome).toBe("online");
      // Audit redactor masks any key containing "token", while structured runtime log preserves tokenRotated=true
      expect(
        logs.some((line) => line.includes('"event":"management_bot_recovered"') && line.includes('"tokenRotated":true'))
      ).toBe(true);

      // Zero secret token leaks in faults, logs, or audit records!
      const serialized = JSON.stringify({
        faults: running.supervisor.getRecordedFaults(),
        logs,
        audits
      });
      for (const secret of [
        TEST_IDS.bots.paperclip.token,
        TEST_IDS.bots.codex.token,
        badRevokedToken,
        mismatchedIdentityToken,
        rotatedToken
      ]) {
        expect(serialized).not.toContain(secret);
      }

      await running.stop();
    }

    // --- Sub-case 2: Fatal Gateway Close 4014 (Disallowed Intents) ---
    {
      const clock = createVirtualClock("2026-12-25T17:30:00.000Z");
      const config = createTestConfig();
      const env = createTestEnv();
      const tokens = createTestBotTokens();
      const restState: MockRestServerState = {
        verifyOverrideByRole: {},
        postOverrideByRole: {},
        messagesByChannel: new Map([[TEST_IDS.parentChannelId, []]]),
        registeredCommandsCount: 0,
        interactionEdits: []
      };
      const discord = new DiscordMultiBotClient({
        config,
        tokens,
        fetchImpl: createMockDiscordRestFetch(restState)
      });
      clientsToDispose.push(discord);
      const fakePaperclip = new FakePaperclipServer({ now: clock.now });
      const store = new StateStore(":memory:");
      storesToClose.push(store);
      const coordinator = new TeamCoordinator({
        config,
        paperclip: fakePaperclip,
        discord,
        store,
        env,
        now: clock.now
      });
      const managersByRole = new Map<BotRole, MockGatewayManager>();
      const running = await runCliStart({
        config,
        env,
        tokens,
        discord,
        coordinator,
        store,
        disablePollTimer: true,
        recoveryBaseDelayMs: 25,
        logger: { log: () => {}, error: () => {} },
        createGatewaySession: (opts) => {
          const mgr = new MockGatewayManager();
          managersByRole.set(opts.role, mgr);
          return new DiscordGatewaySession({
            ...opts,
            reconnectBaseDelayMs: 60_000,
            createWebSocketManager: () => mgr
          });
        }
      });
      supervisorsToStop.push(running.supervisor);

      managersByRole.get("paperclip")!.emit(WebSocketShardEvents.Closed, 4014);
      await running.supervisor.flushPendingCallbacks();

      expect(running.supervisor.getManagementHealth()).toMatchObject({
        degraded: true,
        status: "attention",
        authFailed: true,
        reconnectSuppressed: true
      });
      expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(false);
      expect(discord.getBotStatus("codex").state).toBe("online");
      expect(discord.getBotStatus("antigravity").state).toBe("online");

      // After operator re-enables privileged intent in Discord Developer Portal, recoverManagementBot() restores it cleanly
      const recovered = await running.supervisor.recoverManagementBot();
      expect(recovered).toEqual({ recovered: true, state: "online" });
      expect(running.supervisor.getManagementHealth()).toMatchObject({
        degraded: false,
        status: "online",
        authFailed: false,
        reconnectSuppressed: false
      });

      await running.stop();
    }

    // --- Sub-case 3: Runtime REST 401 on Paperclip during runPollTick() ---
    {
      const clock = createVirtualClock("2026-12-25T17:45:00.000Z");
      const config = createTestConfig();
      const env = createTestEnv();
      const tokens = createTestBotTokens();
      const restState: MockRestServerState = {
        verifyOverrideByRole: {},
        postOverrideByRole: {},
        messagesByChannel: new Map([[TEST_IDS.parentChannelId, []]]),
        registeredCommandsCount: 0,
        revokedTokens: new Set<string>(),
        extraTokens: new Map([
          [
            `Bot ${rotatedToken}`,
            {
              role: "paperclip",
              userId: TEST_IDS.bots.paperclip.userId,
              appId: TEST_IDS.bots.paperclip.appId,
              bot: true
            }
          ]
        ]),
        interactionEdits: []
      };

      const discord = new DiscordMultiBotClient({
        config,
        tokens,
        fetchImpl: createMockDiscordRestFetch(restState)
      });
      clientsToDispose.push(discord);
      const fakePaperclip = new FakePaperclipServer({ now: clock.now });
      const store = new StateStore(":memory:");
      storesToClose.push(store);
      const coordinator = new TeamCoordinator({
        config,
        paperclip: fakePaperclip,
        discord,
        store,
        env,
        now: clock.now
      });

      const running = await runCliStart({
        config,
        env,
        tokens,
        discord,
        coordinator,
        store,
        disablePollTimer: true,
        recoveryBaseDelayMs: 25,
        logger: { log: () => {}, error: () => {} },
        createGatewaySession: (opts) =>
          new DiscordGatewaySession({
            ...opts,
            reconnectBaseDelayMs: 60_000,
            createWebSocketManager: () => new MockGatewayManager()
          })
      });
      supervisorsToStop.push(running.supervisor);

      const task = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-r2-06-rest401",
        interactionToken: "tok-r2-06-rest401",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "discuss", request: "Paperclip runtime REST 401 test" }
      });

      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Paperclip system notice triggering runtime REST 401",
        authorAgentId: null,
        authorType: "system"
      });
      fakePaperclip.addServerComment(task.issueId!, {
        body: "[share] Antigravity delivers normally despite Paperclip REST 401",
        authorAgentId: TEST_IDS.bots.antigravity.agentId
      });

      // Revoke Paperclip's live token before poll tick drains outbox
      restState.revokedTokens!.add(TEST_IDS.bots.paperclip.token);
      await running.supervisor.runPollTick();
      await running.supervisor.flushPendingCallbacks();

      expect(running.supervisor.getManagementHealth()).toMatchObject({
        degraded: true,
        status: "attention",
        authFailed: true,
        reconnectSuppressed: true
      });
      expect(running.supervisor.hasPendingRecovery("paperclip")).toBe(false);
      expect(running.supervisor.getSession("paperclip")).toBeUndefined();
      expect(discord.getBotStatus("codex").state).toBe("online");
      expect(discord.getBotStatus("antigravity").state).toBe("online");

      // Triggering Paperclip outbox row stays pending (0 dead_letter!) while Antigravity delivered cleanly
      const outboxBeforeRecover = store.listOutboxForThread(task.threadId!);
      expect(outboxBeforeRecover.filter((r) => r.status === "dead_letter")).toHaveLength(0);
      expect(
        outboxBeforeRecover.find((r) =>
          r.payloadText.includes("Paperclip system notice triggering runtime REST 401")
        )?.status
      ).toBe("pending");

      const threadMsgsBefore = restState.messagesByChannel.get(task.threadId!) ?? [];
      expect(
        threadMsgsBefore.some(
          (m) =>
            m.authorId === TEST_IDS.bots.antigravity.userId &&
            m.content.includes("Antigravity delivers normally despite Paperclip REST 401")
        )
      ).toBe(true);

      // Seed a missed human message while Paperclip was down, then recover with rotated token
      threadMsgsBefore.push({
        id: "950000000000000202",
        content: "Human reply during Paperclip REST 401 outage",
        authorId: TEST_IDS.ownerDiscordUserId,
        authorBot: false,
        authorUsername: "Owner"
      });
      restState.messagesByChannel.set(task.threadId!, threadMsgsBefore);

      const recovered = await running.supervisor.recoverManagementBot({ token: rotatedToken });
      expect(recovered).toEqual({ recovered: true, state: "online" });
      expect(running.supervisor.getManagementHealth()).toMatchObject({
        degraded: false,
        status: "online",
        authFailed: false,
        reconnectSuppressed: false
      });

      const threadMsgsAfter = restState.messagesByChannel.get(task.threadId!) ?? [];
      expect(
        threadMsgsAfter.some(
          (m) =>
            m.authorId === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("Paperclip system notice triggering runtime REST 401")
        )
      ).toBe(true);
      expect(
        (await fakePaperclip.listComments(task.issueId!)).some((c) =>
          c.body.includes("Human reply during Paperclip REST 401 outage")
        )
      ).toBe(true);
      expect(
        store.listOutboxForThread(task.threadId!).filter((r) => r.status === "dead_letter")
      ).toHaveLength(0);

      await running.stop();
    }
  });
});
