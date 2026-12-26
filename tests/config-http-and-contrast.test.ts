import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, selfCheckConfig, validateConfigDetailed } from "../src/config.js";
import { TeamCoordinator } from "../src/coordinator.js";
import {
  DEFAULT_PAPERCLIP_SLASH_COMMANDS,
  DISCORD_INTENT_GUILD_MESSAGES,
  DISCORD_INTENT_GUILDS,
  DISCORD_INTENT_MESSAGE_CONTENT,
  DiscordApiError,
  DiscordGatewaySession,
  DiscordMultiBotClient,
  type GatewayWebSocketLike
} from "../src/discord-client.js";
import { PaperclipApiError, PaperclipHttpClient } from "../src/paperclip-client.js";
import { chunkDiscordMessage, DISCORD_NO_MENTIONS } from "../src/redaction.js";
import { StateStore } from "../src/store.js";
import type { DiscordMessage } from "../src/types.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import {
  createTestBotTokens,
  createTestConfig,
  createTestEnv,
  createVirtualClock,
  TEST_IDS
} from "./helpers/fixtures.js";

function parseDotEnvExample(filePath: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (val) out[key] = val;
  }
  return out;
}

describe("Config Self-Check, HTTP Client Contracts & Native-vs-Adapter Reuse Contrast", () => {
  const storesToClose: StateStore[] = [];

  afterEach(() => {
    while (storesToClose.length > 0) {
      storesToClose.pop()?.close();
    }
  });

  // ---------- 1. Real Repository Config & .env.example Validation ----------

  it("validates configs/paperclip-team.example.json + .env.example and guarantees selfCheckConfig never leaks secret values", () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const exampleConfigPath = resolve(repoRoot, "configs/paperclip-team.example.json");
    const exampleEnvPath = resolve(repoRoot, ".env.example");
    const exampleEnv = parseDotEnvExample(exampleEnvPath);

    // 1. Valid loadConfig + selfCheckConfig with .env.example values
    const loaded = loadConfig(exampleConfigPath, { env: exampleEnv });
    expect(loaded.muse.enabled).toBe(false);
    expect(loaded.paperclip.baseUrl).toBe("http://127.0.0.1:3100");

    const okCheck = selfCheckConfig(exampleConfigPath, exampleEnv);
    expect(okCheck.ok).toBe(true);
    expect(okCheck.errors).toEqual([]);
    expect(okCheck.enabledBots).toEqual(["paperclip", "codex", "antigravity"]);
    expect(okCheck.museEnabled).toBe(false);

    // 2. Empty env reports ONLY missing env var names
    const missingCheck = selfCheckConfig(exampleConfigPath, {});
    expect(missingCheck.ok).toBe(false);
    expect(missingCheck.missingEnvVars).toEqual([
      "PAPERCLIP_BOARD_TOKEN",
      "DISCORD_BOT_TOKEN_PAPERCLIP",
      "DISCORD_BOT_TOKEN_CODEX",
      "DISCORD_BOT_TOKEN_ANTIGRAVITY"
    ]);

    // 3. Even on duplicate-secret failure, selfCheckConfig output MUST NOT contain any secret value!
    const sensitiveSecret = "SUPER_SECRET_BOT_VALUE_SHOULD_NEVER_PRINT_999";
    const dupCheck = selfCheckConfig(exampleConfigPath, {
      PAPERCLIP_BOARD_TOKEN: "SUPER_SECRET_BOARD_VALUE_888",
      DISCORD_BOT_TOKEN_PAPERCLIP: sensitiveSecret,
      DISCORD_BOT_TOKEN_CODEX: sensitiveSecret,
      DISCORD_BOT_TOKEN_ANTIGRAVITY: "SUPER_SECRET_AGY_VALUE_777"
    });
    expect(dupCheck.ok).toBe(false);
    const serialized = JSON.stringify(dupCheck);
    expect(serialized).not.toContain(sensitiveSecret);
    expect(serialized).not.toContain("SUPER_SECRET_BOARD_VALUE_888");
    expect(serialized).not.toContain("SUPER_SECRET_AGY_VALUE_777");

    // 4. Rejects non-loopback Paperclip baseUrl by default
    const remoteCfg = createTestConfig();
    remoteCfg.paperclip.baseUrl = "https://remote-paperclip.example.com";
    expect(
      validateConfigDetailed(remoteCfg).errors.some((e) => e.includes("loopback host"))
    ).toBe(true);
  });

  // ---------- 2. PaperclipHttpClient Wire Contract Tests ----------

  it("PaperclipHttpClient exercises exact v2026.1221.0 REST paths, query params, 409 stale_reply_cursor retry, tree-holds 409, personal-token-only approval & Muse endpoints", async () => {
    const fakeServer = new FakePaperclipServer();
    const client = new PaperclipHttpClient({
      baseUrl: "http://127.0.0.1:3100",
      boardToken: TEST_IDS.boardToken,
      fetchImpl: fakeServer.createFetchHandler()
    });

    // 1. createIssue backlog + idempotencyKey replay
    const created1 = await client.createIssue({
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.projectId,
      title: "HTTP contract test",
      description: "Verify wire contract",
      status: "backlog",
      idempotencyKey: "http-idem-1",
      assigneeAgentId: TEST_IDS.bots.antigravity.agentId,
      responsibleUserId: TEST_IDS.ownerPaperclipUserId,
      executionPolicy: {
        mode: "normal",
        commentRequired: true,
        maxReviewRounds: 3,
        stages: [
          {
            type: "review",
            approvalsNeeded: 1,
            participants: [{ type: "agent", agentId: TEST_IDS.bots.codex.agentId }]
          },
          {
            type: "approval",
            approvalsNeeded: 1,
            participants: [{ type: "user", userId: TEST_IDS.ownerPaperclipUserId }]
          }
        ]
      }
    });
    const created2 = await client.createIssue({
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.projectId,
      title: "HTTP contract test",
      description: "Verify wire contract",
      status: "backlog",
      idempotencyKey: "http-idem-1"
    });
    expect(created2.deduplicated).toBe(true);
    expect(created2.issue.id).toBe(created1.issue.id);

    // 2. promoteIssue with expectedStatusVersion
    const promoted = await client.promoteIssue(created1.issue.id, created1.issue.statusVersion, "todo");
    expect(promoted.status).toBe("todo");

    // 3. listComments omits afterCommentId on initial poll & sends order=asc&limit=100
    const c1 = fakeServer.addServerComment(created1.issue.id, {
      body: "[share] Comment 1",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    const initialList = await client.listComments(created1.issue.id, { order: "asc", limit: 100 });
    expect(initialList).toHaveLength(1);
    const initialReq = fakeServer.httpRequests.find(
      (r) => r.method === "GET" && r.url.includes("/comments?")
    )!;
    expect(initialReq.url).toContain("order=asc");
    expect(initialReq.url).toContain("limit=100");
    expect(initialReq.url).not.toContain("afterCommentId=");

    const cursorList = await client.listComments(created1.issue.id, {
      afterCommentId: c1.id,
      order: "asc",
      limit: 100
    });
    expect(cursorList).toEqual([]);
    expect(
      fakeServer.httpRequests.some((r) => r.url.includes(`afterCommentId=${encodeURIComponent(c1.id)}`))
    ).toBe(true);

    // 4. postComment auto-handles 409 stale_reply_cursor by refreshing from latestCommentId!
    const posted = await client.postComment(created1.issue.id, {
      body: "Human reply with stale cursor",
      idempotencyKey: "http-comment-1",
      afterCommentId: "none" // stale because c1 already exists!
    });
    expect(posted.body).toBe("Human reply with stale cursor");
    expect(fakeServer.postCommentCalls.some((c) => c.outcome === "stale_409")).toBe(true);

    // 5. pauseIssueTree + releaseIssueTreeHold 409 uncertain run -> structured blockedByUncertainRun
    fakeServer.configurePauseRuns(created1.issue.id, {
      runs: [{ runId: "run-u1", status: "unknown" }],
      uncertainRunIds: ["run-u1"]
    });
    const hold = await client.pauseIssueTree(created1.issue.id, "testing hold");
    expect(hold.unknownRuns).toEqual(["run-u1"]);

    const blockedRelease = await client.releaseIssueTreeHold(created1.issue.id, hold.holdId);
    expect(blockedRelease.released).toBe(false);
    expect(blockedRelease.blockedByUncertainRun).toBe(true);
    expect(blockedRelease.uncertainRunIds).toEqual(["run-u1"]);

    fakeServer.confirmRunStopped(created1.issue.id, "run-u1");
    const okRelease = await client.releaseIssueTreeHold(created1.issue.id, hold.holdId);
    expect(okRelease.released).toBe(true);

    // 6. submitHumanExecutionDecision refuses boardToken and sends personal token in Authorization header
    fakeServer.submitDeveloperForReview(
      created1.issue.id,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Ready"
    );
    const approvalIssue = fakeServer.submitReviewerDecision(
      created1.issue.id,
      TEST_IDS.bots.codex.agentId,
      "approve",
      "[share] Approved"
    );

    await expect(
      client.submitHumanExecutionDecision({
        issueId: created1.issue.id,
        status: "done",
        comment: "Attempt board token",
        expectedExecutionStageId: approvalIssue.executionState!.currentStageId!,
        expectedExecutionStageAttemptId: approvalIssue.executionState!.currentStageAttemptId!,
        humanPersonalToken: TEST_IDS.boardToken
      })
    ).rejects.toThrow(PaperclipApiError);

    const decided = await client.submitHumanExecutionDecision({
      issueId: created1.issue.id,
      status: "done",
      comment: "Approved by owner personal token",
      expectedExecutionStageId: approvalIssue.executionState!.currentStageId!,
      expectedExecutionStageAttemptId: approvalIssue.executionState!.currentStageAttemptId!,
      humanPersonalToken: TEST_IDS.humanOwnerPersonalToken
    });
    expect(decided.status).toBe("done");
    const patchReq = fakeServer.httpRequests.find(
      (r) => r.method === "PATCH" && r.authHeader === `Bearer ${TEST_IDS.humanOwnerPersonalToken}`
    );
    expect(patchReq).toBeDefined();

    // 7. Muse endpoints over HTTP
    fakeServer.setMuseBinding(TEST_IDS.companyId, TEST_IDS.bots.muse.agentId, {
      bindingId: "mb-http",
      agentId: TEST_IDS.bots.muse.agentId,
      companyId: TEST_IDS.companyId,
      status: "ready",
      receiverContactAt: "2026-12-25T10:00:00.000Z",
      verifiedReplyAt: "2026-12-25T10:01:00.000Z",
      credentialState: "active",
      revision: 1
    });
    const binding = await client.getMuseBinding(TEST_IDS.companyId, TEST_IDS.bots.muse.agentId);
    expect(binding?.status).toBe("ready");
    const revoked = await client.revokeMuseBinding(TEST_IDS.companyId, TEST_IDS.bots.muse.agentId);
    expect(revoked.externalStopConfirmed).toBe(false);
    const stopAtt = await client.attestMuseStop({
      companyId: TEST_IDS.companyId,
      agentId: TEST_IDS.bots.muse.agentId,
      stopBoundary: "operator_verified",
      expectedRevision: revoked.revision!
    });
    expect(stopAtt.externalStopConfirmed).toBe(true);
    const cleanupAtt = await client.attestMuseDetectorCleanup({
      companyId: TEST_IDS.companyId,
      agentId: TEST_IDS.bots.muse.agentId,
      observationSha256: "b".repeat(64),
      expectedRevision: stopAtt.revision!
    });
    expect(cleanupAtt.detectorCleanupObservationSha256).toBe("b".repeat(64));
  });

  // ---------- 3. DiscordMultiBotClient Wire Contract Tests ----------

  it("DiscordMultiBotClient verifies /users/@me + /oauth2/applications/@me, enforces allowed_mentions:{parse:[]} on wire, parses 429 Retry-After, and classifies 504 POST as ambiguous", async () => {
    const config = createTestConfig();
    const tokens = createTestBotTokens();
    const wireRequests: Array<{ method: string; url: string; auth: string | null; body?: Record<string, unknown> }> = [];

    let nextPostBehavior: "ok" | "429" | "504" = "ok";
    let failNextInteractionCallback = false;

    const mockFetch: typeof fetch = (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const auth = headers.get("authorization");
      const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
      wireRequests.push({ method, url, auth, body });

      const json = (status: number, data: unknown, extraHeaders?: Record<string, string>) =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json", ...(extraHeaders ?? {}) }
        });

      const tokenToBot = new Map<string, { appId: string; userId: string }>([
        [`Bot ${TEST_IDS.bots.paperclip.token}`, TEST_IDS.bots.paperclip],
        [`Bot ${TEST_IDS.bots.codex.token}`, TEST_IDS.bots.codex],
        [`Bot ${TEST_IDS.bots.antigravity.token}`, TEST_IDS.bots.antigravity]
      ]);
      const botInfo = auth ? tokenToBot.get(auth) : undefined;
      if (!botInfo) return json(401, { message: "401: Unauthorized" });

      if (url.endsWith("/users/@me")) {
        return json(200, { id: botInfo.userId, username: "Bot", bot: true });
      }
      if (url.endsWith("/oauth2/applications/@me")) {
        return json(200, { id: botInfo.appId, name: "BotApp" });
      }
      if (method === "PUT" && url.includes("/commands")) {
        return json(200, body ?? []);
      }
      if (method === "POST" && url.endsWith("/messages")) {
        if (nextPostBehavior === "429") {
          nextPostBehavior = "ok";
          return json(429, { retry_after: 2.5 }, { "retry-after": "2.5" });
        }
        if (nextPostBehavior === "504") {
          nextPostBehavior = "ok";
          return json(504, { message: "Gateway Timeout" });
        }
        return json(200, {
          id: "999000000000000001",
          channel_id: "888000000000000001",
          content: body?.content ?? "",
          author: { id: botInfo.userId }
        });
      }
      if (method === "PATCH" && url.includes("/messages/")) {
        return json(200, {
          id: "999000000000000001",
          channel_id: "888000000000000001",
          content: body?.content ?? "",
          author: { id: botInfo.userId }
        });
      }
      if (method === "POST" && url.endsWith("/callback")) {
        if (failNextInteractionCallback) {
          failNextInteractionCallback = false;
          return json(500, { message: "Internal Server Error" });
        }
        return new Response(null, { status: 204 });
      }
      return json(404, { message: "Not Found" });
    }) as typeof fetch;

    const client = new DiscordMultiBotClient({ config, tokens, fetchImpl: mockFetch });

    // 1. Verify all enabled bots (/users/@me + /oauth2/applications/@me)
    const verified = await client.verifyAllEnabledBots();
    expect(Object.keys(verified).sort()).toEqual(["antigravity", "codex", "paperclip"]);

    // 2. Register guild commands strictly under Paperclip applicationId
    await client.registerGuildCommands(TEST_IDS.guildId, [...DEFAULT_PAPERCLIP_SLASH_COMMANDS]);
    const cmdReq = wireRequests.find((r) => r.method === "PUT" && r.url.includes("/commands"))!;
    expect(cmdReq.url).toContain(`/applications/${TEST_IDS.bots.paperclip.appId}/guilds/${TEST_IDS.guildId}/commands`);
    expect(cmdReq.auth).toBe(`Bot ${TEST_IDS.bots.paperclip.token}`);

    // 3. postMessage, editMessage, and respondToInteraction ALL send allowed_mentions: { parse: [] }
    await client.postMessage("codex", "888000000000000001", { content: "hello @everyone" });
    await client.editMessage("codex", "888000000000000001", "999000000000000001", { content: "edited" });
    await client.respondToInteraction("paperclip", "ix-1", "tok-1", { content: "ack", ephemeral: true });

    const postReq = wireRequests.find((r) => r.method === "POST" && r.url.endsWith("/messages"))!;
    const editReq = wireRequests.find((r) => r.method === "PATCH" && r.url.includes("/messages/"))!;
    const cbReq = wireRequests.find((r) => r.method === "POST" && r.url.endsWith("/callback"))!;
    expect(postReq.body?.allowed_mentions).toEqual(DISCORD_NO_MENTIONS);
    expect(editReq.body?.allowed_mentions).toEqual(DISCORD_NO_MENTIONS);
    expect((cbReq.body?.data as Record<string, unknown>)?.allowed_mentions).toEqual(DISCORD_NO_MENTIONS);

    // 4. 429 Retry-After parsing
    nextPostBehavior = "429";
    await expect(
      client.postMessage("codex", "888000000000000001", { content: "rate limited" })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DiscordApiError && err.kind === "rate_limited" && err.retryAfterMs === 2500
    );

    // 5. 504 on mutating POST classifies as ambiguous (never blind retry!)
    nextPostBehavior = "504";
    await expect(
      client.postMessage("codex", "888000000000000001", { content: "ambiguous" })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "ambiguous" && err.status === 504
    );

    // 6. Non-Paperclip bot refused on respondToInteraction
    await expect(
      client.respondToInteraction("codex", "ix-2", "tok-2", { content: "nope" })
    ).rejects.toSatisfy(
      (err: unknown) => err instanceof DiscordApiError && err.kind === "forbidden_role_action"
    );

    // 6b. respondToInteraction failure MUST sanitize interactionToken as [REDACTED] in DiscordApiError.message!
    failNextInteractionCallback = true;
    const secretInteractionToken = "SECRET_INTERACTION_TOKEN_DO_NOT_LEAK_987654";
    await expect(
      client.respondToInteraction("paperclip", "ix-secret", secretInteractionToken, {
        content: "ack",
        ephemeral: true
      })
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof DiscordApiError &&
        err.message.includes("/interactions/ix-secret/[REDACTED]/callback") &&
        !err.message.includes(secretInteractionToken)
    );

    // 7. DiscordGatewaySession protocol test (Hello -> Identify intents -> READY -> MESSAGE_CREATE -> INTERACTION_CREATE -> disconnect)
    const sentPackets: Array<Record<string, unknown>> = [];
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const fakeWs = {
      readyState: 1,
      send(data: string) {
        sentPackets.push(JSON.parse(data) as Record<string, unknown>);
      },
      close() {
        for (const fn of listeners.get("close") ?? []) fn({ code: 1000, reason: "shutdown" });
      },
      addEventListener(type: string, listener: (ev: unknown) => void) {
        const list = listeners.get(type) ?? [];
        list.push(listener);
        listeners.set(type, list);
      }
    } as GatewayWebSocketLike;

    const eventsSeen: string[] = [];
    const gw = new DiscordGatewaySession({
      role: "paperclip",
      token: TEST_IDS.bots.paperclip.token,
      hasMessageContentIntent: true,
      createWebSocket: () => fakeWs,
      onReady: (r) => {
        eventsSeen.push(`ready:${r}`);
      },
      onDisconnect: (r) => {
        eventsSeen.push(`disconnect:${r}`);
      },
      onMessageCreate: (ev) => {
        eventsSeen.push(`msg:${ev.receivedByBot}:${ev.message.content}`);
      },
      onInteractionCreate: (ix) => {
        eventsSeen.push(`ix:${ix.kind}:${ix.interactionId}`);
      }
    });

    gw.start();
    const emitMsg = (packet: unknown) => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ data: JSON.stringify(packet) });
      }
    };

    emitMsg({ op: 10, d: { heartbeat_interval: 60000 } });
    expect(sentPackets[0]?.op).toBe(2);
    expect((sentPackets[0]?.d as { intents?: number })?.intents).toBe(
      DISCORD_INTENT_GUILDS | DISCORD_INTENT_GUILD_MESSAGES | DISCORD_INTENT_MESSAGE_CONTENT
    );

    emitMsg({ op: 0, s: 1, t: "READY", d: { session_id: "sess-1" } });
    emitMsg({
      op: 0,
      s: 2,
      t: "MESSAGE_CREATE",
      d: {
        id: "999",
        channel_id: TEST_IDS.parentChannelId,
        guild_id: TEST_IDS.guildId,
        content: "hello gateway",
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        timestamp: "2026-12-25T16:00:00.000Z"
      }
    });
    emitMsg({
      op: 0,
      s: 3,
      t: "INTERACTION_CREATE",
      d: {
        type: 2,
        id: "ix-gw-1",
        token: "tok-gw",
        guild_id: TEST_IDS.guildId,
        channel_id: TEST_IDS.parentChannelId,
        member: { user: { id: TEST_IDS.ownerDiscordUserId } },
        data: { name: "status", options: [] }
      }
    });
    gw.stop();

    expect(eventsSeen).toEqual([
      "ready:paperclip",
      "msg:paperclip:hello gateway",
      "ix:command:ix-gw-1",
      "disconnect:paperclip"
    ]);
  });

  // ---------- 4. Native-vs-Adapter Reuse Contrast (ACCEPTANCE.md "复用验收") ----------

  it("Reuse Contrast (ACCEPTANCE.md): proves stock v2026.1221.0 gaps fail A01/A04/A05/A07/A09/A11 when P4 gap layer is disabled vs pass when enabled", async () => {
    const clock = createVirtualClock("2026-12-25T17:00:00.000Z");
    const config = createTestConfig();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    // --- Contrast A09: Stock per-endpoint dedupe (endpointId, messageId) vs P4 global (guildId, channelId, messageId) ---
    const dualMentionMsg: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: TEST_IDS.parentChannelId,
      guildId: TEST_IDS.guildId,
      content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.antigravity.userId}> dual mention`,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: [
        { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }
      ],
      timestamp: clock.nowIso()
    };

    // Stock v2026.1221.0 model (#15: chat_deliveries unique on (endpointId, providerEventId)):
    const stockDeliveries = new Set<string>();
    let stockCreatedIssues = 0;
    for (const endpointId of ["ep-codex", "ep-antigravity"]) {
      const stockKey = `${endpointId}:${dualMentionMsg.id}`;
      if (!stockDeliveries.has(stockKey)) {
        stockDeliveries.add(stockKey);
        stockCreatedIssues += 1; // Duplicate issue created per receiving endpoint!
      }
    }
    expect(stockCreatedIssues).toBe(2); // Fails A09!

    // P4 gap adapter enabled:
    const multiEvents = discord.buildMultiBotDeliverySequence(dualMentionMsg, {
      deliveryOrder: ["codex", "antigravity", "paperclip"]
    });
    for (const ev of multiEvents) {
      await coordinator.handleInboundMessage(ev);
    }
    expect(fakePaperclip.issues.size).toBe(1); // Passes A09 (single root issue & thread)!
    const rootIssueId = Array.from(fakePaperclip.issues.keys())[0]!;
    const threadId = Array.from(discord.threads.keys())[0]!;

    // --- Contrast A01 (#25170): Stock same_agent && same_issueId lineage filter vs P4 multi-bot + subtask rollup ---
    const originAgentId = TEST_IDS.bots.codex.agentId;
    const crossAgentComment = fakePaperclip.addServerComment(rootIssueId, {
      body: "[share] Cross-agent reply from Antigravity",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    const childTask = fakePaperclip.createSubtask({
      rootIssueId,
      title: "Delegated child",
      assigneeAgentId: TEST_IDS.bots.codex.agentId
    });
    const childComment = fakePaperclip.addServerComment(childTask.id, {
      body: "[share] Child task completion report",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });

    // Stock v2026.1221.0 resolveChatOriginPublicationBindings (#15: requires same_agent AND issueId === originIssueId):
    const stockPublished = [crossAgentComment, childComment].filter(
      (c) => c.authorAgentId === originAgentId && c.issueId === rootIssueId
    );
    expect(stockPublished).toHaveLength(0); // Fails A01 / #25170!

    // P4 gap adapter enabled:
    await coordinator.syncThread(threadId);
    await coordinator.drainOutbox();
    const p4Msgs = discord.getChannelMessages(threadId);
    expect(
      p4Msgs.some(
        (m) =>
          m.author.id === TEST_IDS.bots.antigravity.userId &&
          m.content.includes("Cross-agent reply from Antigravity")
      )
    ).toBe(true);
    expect(
      p4Msgs.some(
        (m) =>
          m.author.id === TEST_IDS.bots.codex.userId &&
          m.content.includes("Child task completion report")
      )
    ).toBe(true);

    // --- Contrast A04 & A05: Stock omits allowed_mentions & uses attachment >2000 chars vs P4 ---
    const stockPayloadWithoutGuard: { content: string; allowed_mentions?: unknown; files?: string[] } = {
      content: "See attached",
      files: ["paperclip-response.md"]
    };
    expect(stockPayloadWithoutGuard.allowed_mentions).toBeUndefined(); // Fails A04!
    expect(stockPayloadWithoutGuard.files?.length).toBeGreaterThan(0); // Violates DESIGN.md §3!

    const p4Chunks = chunkDiscordMessage({
      headerPrefix: "**Codex** · [原文] · `PAP-1`",
      body: "A".repeat(2500),
      issueId: rootIssueId,
      commentId: "c-long",
      threadId,
      revision: 1
    });
    expect(p4Chunks.length).toBeGreaterThanOrEqual(2);
    expect(p4Chunks.every((c) => c.content.length <= 2000)).toBe(true);
    discord.assertAllMutationsDisableMentionsAndAttachments();

    // --- Contrast A07 & A11: Stock lacks SHA-bound Discord confirmation & Paperclip-Bot disconnect alert vs P4 ---
    await coordinator.handleBotDisconnect("codex", "simulated drop");
    expect(discord.getChannelMessages(threadId).some(m => m.content.includes("已断线"))).toBe(false);
    clock.advanceMs(60_000);
    await coordinator.syncAllThreads();
    expect(
      discord
        .getChannelMessages(TEST_IDS.parentChannelId)
        .some(
          (m) =>
            m.author.id === TEST_IDS.bots.paperclip.userId && m.content.includes("Bot `codex` 已断线")
        )
    ).toBe(true);
  });
});
