import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";

describe("A05: Outage Backfill, 429 Retry-After, Ambiguous Send Reconciliation & Real SQLite Restart", () => {
  const tempDirs: string[] = [];
  const openStores: StateStore[] = [];

  afterEach(() => {
    while (openStores.length > 0) {
      try {
        openStores.pop()?.close();
      } catch {
        // already closed in restart test
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDbPath(): string {
    const dir = mkdtempSync(join(tmpdir(), "pdt-a05-"));
    tempDirs.push(dir);
    return join(dir, "state.sqlite");
  }

  async function outboxFixture() {
    const clock = createVirtualClock("2026-12-25T11:00:00.000Z");
    const dbPath = makeTempDbPath();
    const config = createTestConfig({ stateDbPath: dbPath });
    const paperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(dbPath);
    openStores.push(store);
    const coordinator = new TeamCoordinator({
      config, paperclip, discord, store, env: createTestEnv(), now: clock.now
    });
    async function enqueue(role: "codex" | "antigravity", count: number) {
      const created = await coordinator.handleInteraction({
        kind: "command", interactionId: `ix-a05-${role}`, interactionToken: "tok",
        receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId, commandName: "task",
        options: { project: "demo", mode: "discuss", request: `Queue for ${role}` }
      });
      for (let n = 0; n < count; n++) {
        paperclip.addServerComment(created.issueId!, {
          body: `[share] ${role} queued ${n}`, authorAgentId: TEST_IDS.bots[role].agentId
        });
      }
      await coordinator.syncThread(created.threadId!);
      return created.threadId!;
    }
    return { clock, discord, store, coordinator, enqueue };
  }

  it.each(["disconnected", "attention", "deferred", "online", "targeted"] as const)(
    "selects online lane heads before LIMIT even with a %s backlog", async state => {
      const { discord, store, coordinator, enqueue } = await outboxFixture();
      await enqueue("codex", 205);
      expect(store.listOutboxByStatus("pending", 300)).toHaveLength(205);
      const target = await enqueue("antigravity", 1);
      if (state === "deferred") {
        discord.injectPostFault("codex", { type: "rate_limited", retryAfterMs: 10000 });
        expect((await coordinator.drainOutbox(1)).retried).toBe(1);
      } else if (state === "disconnected" || state === "attention") {
        discord.setBotConnectionState("codex", state);
      }
      const summary = state === "targeted"
        ? await coordinator.drainOutbox(1, { onlyBotRole: "antigravity" })
        : await coordinator.drainOutbox(state === "online" ? 2 : 1);
      expect(summary.sent).toBe(state === "online" ? 2 : 1);
      expect(discord.getChannelMessages(target).some(m => m.content.includes("antigravity queued"))).toBe(true);
    }
  );

  it("reconciles beyond the latest page and quarantines a stuck history cursor", async () => {
    const { discord, store, coordinator, enqueue } = await outboxFixture();
    const target = await enqueue("codex", 1);
    discord.injectPostFault("codex", { type: "ambiguous_landed", status: 504 });
    expect((await coordinator.drainOutbox()).deliveryUnknown).toBe(1);
    for (let n = 0; n < 112; n++) {
      await discord.postMessage("paperclip", target, { content: `noise ${n}` });
    }
    const list = discord.listChannelMessages.bind(discord);
    discord.listChannelMessages = async () => [];
    expect((await coordinator.reconcileDeliveryUnknown()).stillUnknownAlerted).toBe(1);
    discord.listChannelMessages = (role, channel, opts) => list(role, channel, { limit: opts?.limit });
    expect((await coordinator.reconcileDeliveryUnknown()).stillUnknownAlerted).toBe(1);
    expect(store.listOutboxByStatus("delivery_unknown")).toHaveLength(1);
    discord.listChannelMessages = list;
    expect((await coordinator.reconcileDeliveryUnknown()).reconciledSent).toBe(1);
    expect((await coordinator.drainOutbox()).sent).toBe(0);
    expect(discord.getChannelMessages(target).filter(m => m.content.includes("codex queued"))).toHaveLength(1);
  });

  it("never reopens a row retracted while the history probe is waiting", async () => {
    const { discord, store, coordinator, enqueue } = await outboxFixture();
    const target = await enqueue("codex", 1);
    discord.injectPostFault("codex", { type: "ambiguous_not_landed", status: 504 });
    expect((await coordinator.drainOutbox()).deliveryUnknown).toBe(1);
    await discord.postMessage("paperclip", target, { content: "other message" });
    const row = store.listOutboxByStatus("delivery_unknown")[0]!;
    const list = discord.listChannelMessages.bind(discord);
    discord.listChannelMessages = (...args) => {
      store.cancelPendingOutboxByComment(row.issueId, row.commentId);
      return list(...args);
    };
    expect((await coordinator.reconcileDeliveryUnknown()).rescheduledRetry).toBe(0);
    expect(store.listOutboxByStatus("retracted")).toHaveLength(1);
    expect((await coordinator.drainOutbox()).sent).toBe(0);
  });

  it("honors Discord 429 Retry-After delay without premature retry and preserves per-lane ordering", async () => {
    const clock = createVirtualClock("2026-12-25T11:00:00.000Z");
    const dbPath = makeTempDbPath();
    const config = createTestConfig({ stateDbPath: dbPath });
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(dbPath);
    openStores.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a05-429",
      interactionToken: "tok-429",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Rate limit backoff test" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    fakePaperclip.addServerComment(issueId, {
      body: "[share] Codex message 1 hits 429",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Codex message 2 must wait behind message 1",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });

    await coordinator.syncThread(threadId);
    discord.injectPostFault("codex", { type: "rate_limited", retryAfterMs: 3500 });

    const drain1 = await coordinator.drainOutbox();
    expect(drain1.retried).toBe(1);
    expect(drain1.skippedOrderedBackpressure).toBe(1);
    expect(drain1.sent).toBe(0);

    // Advance only 2000ms (< 3500ms Retry-After) -> msg 1 MUST NOT retry yet AND msg 2 MUST NOT leapfrog msg 1!
    clock.advanceMs(2000);
    const drain2 = await coordinator.drainOutbox();
    expect(drain2.sent).toBe(0);
    expect(drain2.skippedOrderedBackpressure).toBe(1);
    expect(
      discord
        .getChannelMessages(threadId)
        .filter((m) => m.author.id === TEST_IDS.bots.codex.userId)
    ).toHaveLength(0);

    // Advance past 3500ms -> BOTH messages send in strict chronological order (msg 1 before msg 2)!
    clock.advanceMs(2000); // total 4000ms >= 3500ms
    const drain3 = await coordinator.drainOutbox();
    expect(drain3.sent).toBe(2);

    const codexPosts = discord
      .getChannelMessages(threadId)
      .filter((m) => m.author.id === TEST_IDS.bots.codex.userId);
    expect(codexPosts).toHaveLength(2);
    expect(codexPosts[0]!.content).toContain("Codex message 1 hits 429");
    expect(codexPosts[1]!.content).toContain("Codex message 2 must wait behind message 1");
  });

  it("reconciles ambiguous send timeout via [pdt:<tag>] probe (zero duplicate when landed, safe retry when absent, quarantine + alert when probe fails)", async () => {
    const clock = createVirtualClock("2026-12-25T11:10:00.000Z");
    const dbPath = makeTempDbPath();
    const config = createTestConfig({ stateDbPath: dbPath });
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(dbPath);
    openStores.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a05-ambig",
      interactionToken: "tok-ambig",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Ambiguous send reconciliation" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // Case 1: Ambiguous timeout where message ACTUALLY landed on Discord -> must reconcile as sent, ZERO duplicate!
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Landed-before-timeout message",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    await coordinator.syncThread(threadId);
    discord.injectPostFault("antigravity", { type: "ambiguous_landed", status: 504 });

    const d1 = await coordinator.drainOutbox();
    expect(d1.deliveryUnknown).toBe(1);
    expect(store.listOutboxByStatus("delivery_unknown")).toHaveLength(1);

    const rec1 = await coordinator.reconcileDeliveryUnknown();
    expect(rec1.reconciledSent).toBe(1);
    expect(store.listOutboxByStatus("delivery_unknown")).toHaveLength(0);
    await coordinator.drainOutbox();

    const landedCopies = discord
      .getChannelMessages(threadId)
      .filter((m) => m.content.includes("Landed-before-timeout message"));
    expect(landedCopies).toHaveLength(1);

    // Case 2: Ambiguous timeout where message DID NOT land -> probe confirms absent -> retries and posts ONCE!
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Lost-before-landing message",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    await coordinator.syncThread(threadId);
    discord.injectPostFault("codex", { type: "ambiguous_not_landed", status: 504 });

    const d2 = await coordinator.drainOutbox();
    expect(d2.deliveryUnknown).toBe(1);

    const rec2 = await coordinator.reconcileDeliveryUnknown();
    expect(rec2.rescheduledRetry).toBe(1);
    const d2Retry = await coordinator.drainOutbox();
    expect(d2Retry.sent).toBe(1);
    expect(
      discord.getChannelMessages(threadId).filter((m) => m.content.includes("Lost-before-landing message"))
    ).toHaveLength(1);

    // Case 3: Ambiguous timeout AND thread history probe ALSO fails -> stay quarantined delivery_unknown + Paperclip Bot alert!
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Unverifiable-probe-failed message",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    await coordinator.syncThread(threadId);
    discord.injectPostFault("codex", { type: "ambiguous_not_landed", status: 504 });
    await coordinator.drainOutbox();

    discord.setListMessagesFault(threadId, new Error("Discord REST history temporarily unreachable"));
    const rec3 = await coordinator.reconcileDeliveryUnknown();
    expect(rec3.stillUnknownAlerted).toBe(1);

    // Row MUST stay quarantined in delivery_unknown, never blindly retried
    const quarantined = store.listOutboxByStatus("delivery_unknown");
    expect(quarantined).toHaveLength(1);
    expect(quarantined[0]!.payloadText).toContain("Unverifiable-probe-failed message");

    // Paperclip Bot posted alert to thread & recorded audit log
    const alerts = discord
      .getChannelMessages(threadId)
      .filter(
        (m) =>
          m.author.id === TEST_IDS.bots.paperclip.userId &&
          m.content.includes("发送结果不明且无法核对讨论串历史")
      );
    expect(alerts).toHaveLength(1);
    expect(
      store.listAuditLogs({ issueId }).some((a) => a.action === "outbox_delivery_unknown_alert")
    ).toBe(true);

    // Clear probe fault -> recovery succeeds cleanly
    discord.setListMessagesFault(threadId, null);
    const rec4 = await coordinator.reconcileDeliveryUnknown();
    expect(rec4.rescheduledRetry).toBe(1);
    const d4 = await coordinator.drainOutbox();
    expect(d4.sent).toBe(1);
    expect(
      discord
        .getChannelMessages(threadId)
        .filter((m) => m.content.includes("Unverifiable-probe-failed message"))
    ).toHaveLength(1);
  });

  it("survives full process crash & restart on file-backed SQLite: reconciles stale in_flight, backfills missed Paperclip comments & missed Discord human messages without duplicates", async () => {
    const clock = createVirtualClock("2026-12-25T12:00:00.000Z");
    const dbPath = makeTempDbPath();
    const config = createTestConfig({ stateDbPath: dbPath });
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const httpPaperclip1 = new PaperclipHttpClient({
      baseUrl: config.paperclip.baseUrl,
      boardToken: TEST_IDS.boardToken,
      fetchImpl: fakePaperclip.createFetchHandler()
    });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });

    // ---------- PROCESS 1 (Before Crash) ----------
    const store1 = new StateStore(dbPath);
    const coord1 = new TeamCoordinator({
      config,
      paperclip: httpPaperclip1,
      discord,
      store: store1,
      env,
      now: clock.now
    });

    const created = await coord1.handleInteraction({
      kind: "command",
      interactionId: "ix-a05-restart",
      interactionToken: "tok-restart",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Crash recovery test" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // Sync & deliver comment 1 cleanly before crash
    const c1 = fakePaperclip.addServerComment(issueId, {
      body: "[share] Pre-crash delivered comment",
      authorAgentId: TEST_IDS.bots.antigravity.agentId,
      createdAt: "2026-12-25T12:01:00.000Z"
    });
    await coord1.syncThread(threadId);
    await coord1.drainOutbox();

    // Enqueue comment 2, simulate process crashing mid-POST AFTER message actually landed on Discord!
    const c2 = fakePaperclip.addServerComment(issueId, {
      body: "[share] In-flight comment when process crashed",
      authorAgentId: TEST_IDS.bots.codex.agentId,
      createdAt: "2026-12-25T12:02:00.000Z"
    });
    await coord1.syncThread(threadId);
    const pendingBeforeCrash = store1.listPendingOutbox(clock.nowIso(), 10);
    expect(pendingBeforeCrash).toHaveLength(1);
    const inFlightRow = pendingBeforeCrash[0]!;
    store1.markOutboxInFlight(inFlightRow.id, clock.nowIso());
    // Simulate Discord actually having received that exact HTTP POST right before crash!
    discord.seedMessageInChannel({
      id: discord.nextSnowflake(),
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: inFlightRow.payloadText,
      author: {
        id: TEST_IDS.bots.codex.userId,
        username: "Codex",
        bot: true
      },
      timestamp: clock.nowIso()
    });

    // Simulate process death by closing SQLite store
    store1.close();

    // ---------- OUTAGE WINDOW (Adapter is DOWN!) ----------
    clock.advanceMs(60_000);

    // 1. New Paperclip comments arrive while down (AND simulate deleted anchor cursor c2!)
    fakePaperclip.missingAnchorCommentIds.add(c2.id);
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Outage comment from Antigravity",
      authorAgentId: TEST_IDS.bots.antigravity.agentId,
      createdAt: "2026-12-25T12:03:00.000Z"
    });
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Outage comment from Codex",
      authorAgentId: TEST_IDS.bots.codex.agentId,
      createdAt: "2026-12-25T12:04:00.000Z"
    });

    // 2. Authorized human posts two follow-ups in Discord thread while down (plus 1 guest message that MUST be ignored!)
    discord.seedMessageInChannel({
      id: discord.nextSnowflake(),
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "Missed human follow-up #1 during outage",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: "2026-12-25T12:03:30.000Z"
    });
    discord.seedMessageInChannel({
      id: discord.nextSnowflake(),
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "Unauthorized guest message during outage MUST BE IGNORED",
      author: { id: TEST_IDS.guestDiscordUserId, username: "Guest", bot: false },
      timestamp: "2026-12-25T12:03:45.000Z"
    });
    discord.seedMessageInChannel({
      id: discord.nextSnowflake(),
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "Missed human follow-up #2 during outage",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: "2026-12-25T12:04:30.000Z"
    });

    // ---------- PROCESS 2 (Fresh Instance on SAME SQLite File) ----------
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const httpPaperclip2 = new PaperclipHttpClient({
      baseUrl: config.paperclip.baseUrl,
      boardToken: TEST_IDS.boardToken,
      fetchImpl: fakePaperclip.createFetchHandler()
    });
    const coord2 = new TeamCoordinator({
      config,
      paperclip: httpPaperclip2,
      discord,
      store: store2,
      env,
      now: clock.now
    });

    const recovery = await coord2.recoverOnStartup();
    expect(recovery.staleInFlightMoved).toBe(1);
    expect(recovery.reconcile.reconciledSent).toBe(1);
    expect(recovery.backfilledMessages).toBe(2);
    // 2 outage comments + 1 discuss round-2 convergence system summary = 3
    expect(recovery.drain.sent).toBe(3);

    // Verify ZERO duplicate Discord messages across pre-crash, in-flight, and outage comments
    const threadMsgs = discord.getChannelMessages(threadId);
    expect(threadMsgs.filter((m) => m.content.includes("Pre-crash delivered comment"))).toHaveLength(1);
    expect(
      threadMsgs.filter((m) => m.content.includes("In-flight comment when process crashed"))
    ).toHaveLength(1);
    expect(
      threadMsgs.filter((m) => m.content.includes("Outage comment from Antigravity"))
    ).toHaveLength(1);
    expect(threadMsgs.filter((m) => m.content.includes("Outage comment from Codex"))).toHaveLength(1);
    expect(threadMsgs.filter((m) => m.content.includes("讨论已收敛停止"))).toHaveLength(1);

    // Verify exact author IDs preserved after restart
    expect(
      threadMsgs.find((m) => m.content.includes("Outage comment from Antigravity"))!.author.id
    ).toBe(TEST_IDS.bots.antigravity.userId);
    expect(threadMsgs.find((m) => m.content.includes("Outage comment from Codex"))!.author.id).toBe(
      TEST_IDS.bots.codex.userId
    );

    // Verify both authorized human messages were backfilled to Paperclip ONCE and guest message ignored
    const paperclipHumanComments = (fakePaperclip.commentsByIssue.get(issueId) ?? []).filter(
      (c) => c.kvLabels?.pdt_source === "discord_human"
    );
    expect(paperclipHumanComments).toHaveLength(2);
    expect(paperclipHumanComments[0]!.body).toContain("Missed human follow-up #1");
    expect(paperclipHumanComments[1]!.body).toContain("Missed human follow-up #2");
    expect(
      (fakePaperclip.commentsByIssue.get(issueId) ?? []).some((c) =>
        c.body.includes("Unauthorized guest")
      )
    ).toBe(false);

    // Verify second recoverOnStartup() is completely idempotent
    const recovery2 = await coord2.recoverOnStartup();
    expect(recovery2.staleInFlightMoved).toBe(0);
    expect(recovery2.drain.sent).toBe(0);
    expect(
      (fakePaperclip.commentsByIssue.get(issueId) ?? []).filter(
        (c) => c.kvLabels?.pdt_source === "discord_human"
      )
    ).toHaveLength(2);
    expect(c1.id).toBeTruthy();

    discord.assertAllMutationsDisableMentionsAndAttachments();
  });

  it("does not advance lastInboundDiscordMessageId on failed paused write (409) and recovers missed message via backfillInboundThreads after resume", async () => {
    const clock = createVirtualClock("2026-12-25T12:30:00.000Z");
    const dbPath = makeTempDbPath();
    const config = createTestConfig({ stateDbPath: dbPath });
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(dbPath);
    openStores.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a05-watermark",
      interactionToken: "tok-wm",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Watermark monotonicity test" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // 1. Successful human message sets initial watermark
    const msg1Id = discord.nextSnowflake();
    const msg1 = {
      id: msg1Id,
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "Initial human follow-up before pause",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: clock.nowIso()
    };
    discord.seedMessageInChannel(msg1);
    const r1 = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: msg1
    });
    expect(r1.action).toBe("thread_reply_recorded");
    expect(store.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(msg1Id);

    // 2. Pause issue -> board comment write returns 409!
    fakePaperclip.configurePauseRuns(issueId, { runs: [], uncertainRunIds: [] });
    await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a05-wm-pause",
      interactionToken: "tok-wmp",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: { reason: "Pause before human note" }
    });

    const msg2Id = discord.nextSnowflake();
    const msg2 = {
      id: msg2Id,
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "Human follow-up sent during pause must be recovered after resume",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: clock.nowIso()
    };
    discord.seedMessageInChannel(msg2);
    const r2 = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: msg2
    });
    expect(r2.action).toBe("blocked");
    expect(r2.reason).toBe("paperclip_comment_409_paused");
    // Watermark MUST NOT advance past msg1Id because msg2 failed!
    expect(store.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(msg1Id);

    // 3. Resume issue -> backfillInboundThreads MUST recover msg2 cleanly and advance watermark to msg2Id!
    await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a05-wm-resume",
      interactionToken: "tok-wmr",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });

    const recovered = await coordinator.backfillInboundThreads();
    expect(recovered).toBe(1);
    expect(store.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(msg2Id);

    const humanComments = (fakePaperclip.commentsByIssue.get(issueId) ?? []).filter(
      (c) => c.kvLabels?.pdt_source === "discord_human"
    );
    expect(humanComments).toHaveLength(2);
    expect(humanComments[1]!.body).toContain(
      "Human follow-up sent during pause must be recovered after resume"
    );

    // 4. Replaying an older message ID MUST NEVER regress the watermark backwards!
    const olderMsgId = (BigInt(msg1Id) - 10n).toString();
    await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: olderMsgId,
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: "Late older message",
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        timestamp: clock.nowIso()
      }
    });
    expect(store.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(msg2Id);
  });
});
