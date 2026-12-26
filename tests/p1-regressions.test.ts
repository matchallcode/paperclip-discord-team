import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import {
  isHeartbeatRunConfirmedRunning,
  PaperclipHttpClient
} from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import type { DiscordMessage } from "../src/types.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import {
  createTestConfig,
  createTestEnv,
  createVirtualClock,
  TEST_IDS
} from "./helpers/fixtures.js";

describe("P1-01..P1-05 Regressions & Paperclip v2026.1221.0 Wire Contracts", () => {
  const tempDirs: string[] = [];
  const openStores: StateStore[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (openStores.length > 0) {
      try {
        openStores.pop()?.close();
      } catch {
        // already closed in simulated crash/restart tests
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeTempDbPath(prefix = "pdt-p1-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return join(dir, "state.sqlite");
  }

  function makeHarness(options?: {
    dbPath?: string;
    useHttpPaperclip?: boolean;
    museEnabled?: boolean;
    approvalTtlSeconds?: number;
    envOverrides?: Record<string, string | undefined>;
    initialIso?: string;
  }) {
    const clock = createVirtualClock(options?.initialIso ?? "2026-12-25T10:00:00.000Z");
    const dbPath = options?.dbPath ?? ":memory:";
    const config = createTestConfig({
      stateDbPath: dbPath,
      museEnabled: options?.museEnabled ?? false,
      approvalTtlSeconds: options?.approvalTtlSeconds ?? 900
    });
    const env = createTestEnv(options?.envOverrides);
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const paperclip = options?.useHttpPaperclip
      ? new PaperclipHttpClient({
          baseUrl: config.paperclip.baseUrl,
          boardToken: TEST_IDS.boardToken,
          fetchImpl: fakePaperclip.createFetchHandler()
        })
      : fakePaperclip;
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(dbPath);
    openStores.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip,
      discord,
      store,
      env,
      now: clock.now
    });
    return { clock, config, env, fakePaperclip, paperclip, discord, store, coordinator };
  }

  // ============================================================================
  // P1-01: Concurrency, Crash Recovery & Replay
  // ============================================================================

  it("P1-01: simultaneous 4-bot Promise.allSettled arrival (empty-content racing full-content AND all-full-content) creates 1 issue, 1 thread, 2 wakeups, 0 rejections", async () => {
    const { clock, fakePaperclip, discord, coordinator } = makeHarness({ museEnabled: true });

    // Case A: 3 empty-content arrivals (muse, codex, antigravity) racing 2 concurrent full-content arrivals (paperclip)
    const canonicalMsgA: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: TEST_IDS.parentChannelId,
      guildId: TEST_IDS.guildId,
      content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.antigravity.userId}> race empty vs full content`,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: [
        { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }
      ],
      timestamp: clock.nowIso()
    };

    const eventsA = discord.buildMultiBotDeliverySequence(canonicalMsgA, {
      deliveryOrder: ["muse", "codex", "antigravity", "paperclip"],
      duplicateRoles: ["paperclip"],
      stripContentForNoIntentBots: true
    });

    const settledA = await Promise.allSettled(
      eventsA.map((ev) => coordinator.handleInboundMessage(ev))
    );

    expect(settledA.filter((r) => r.status === "rejected")).toHaveLength(0);
    const valuesA = settledA.map((r) => (r.status === "fulfilled" ? r.value : null));
    expect(valuesA.filter((v) => v?.action === "deferred_content_missing")).toHaveLength(3);
    expect(valuesA.filter((v) => v?.action === "task_created")).toHaveLength(1);
    expect(
      valuesA.filter((v) => v?.action === "replayed_resumed" && v.outcome === "duplicate_ignored")
    ).toHaveLength(1);

    expect(fakePaperclip.issues.size).toBe(1);
    expect(discord.threads.size).toBe(1);
    expect(fakePaperclip.wakeupCalls).toHaveLength(2);
    expect(fakePaperclip.wakeupCalls.map((w) => w.agentId).sort()).toEqual(
      [TEST_IDS.bots.antigravity.agentId, TEST_IDS.bots.codex.agentId].sort()
    );

    // Case B: All 4 bots arriving simultaneously with FULL content in Promise.allSettled
    const canonicalMsgB: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: TEST_IDS.parentChannelId,
      guildId: TEST_IDS.guildId,
      content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.antigravity.userId}> simultaneous 4-bot full content`,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: [
        { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }
      ],
      timestamp: clock.nowIso()
    };

    const settledB = await Promise.allSettled(
      (["codex", "antigravity", "muse", "paperclip"] as const).map((receivedByBot) =>
        coordinator.handleInboundMessage({
          receivedByBot,
          receiverHasMessageContentIntent: true,
          message: structuredClone(canonicalMsgB)
        })
      )
    );

    expect(settledB.filter((r) => r.status === "rejected")).toHaveLength(0);
    expect(fakePaperclip.issues.size).toBe(2); // +1
    expect(discord.threads.size).toBe(2); // +1
    expect(fakePaperclip.wakeupCalls).toHaveLength(4); // +2
  });

  it("P1-01: mid-flight crash after createIssue (before createThread) on real temp SQLite respects lease lock, then after lease expiry + restart recovers ONLY unfinished steps with stale-owner fencing", async () => {
    const dbPath = makeTempDbPath("pdt-p1-01-issue-");
    const clock = createVirtualClock("2026-12-25T10:10:00.000Z");
    const config = createTestConfig({ stateDbPath: dbPath });
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });

    const store1 = new StateStore(dbPath);
    openStores.push(store1);
    const coord1 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store1,
      env,
      now: clock.now
    });

    const msg: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: TEST_IDS.parentChannelId,
      guildId: TEST_IDS.guildId,
      content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.antigravity.userId}> crash after createIssue`,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: [
        { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }
      ],
      timestamp: clock.nowIso()
    };

    // Stall Process 1 inside createThread (AFTER createIssue already succeeded & persisted createdIssueId)
    let enteredCreateThread!: () => void;
    const enteredCreateThreadPromise = new Promise<void>((res) => {
      enteredCreateThread = res;
    });
    let releaseStalledCreateThread!: (err: Error) => void;
    const stalledCreateThreadPromise = new Promise<never>((_res, rej) => {
      releaseStalledCreateThread = rej;
    });

    const origCreateThread = discord.createThread.bind(discord);
    let interceptedOnce = false;
    const createThreadSpy = vi
      .spyOn(discord, "createThread")
      .mockImplementation((parentChannelId, name, opts) => {
        if (!interceptedOnce) {
          interceptedOnce = true;
          enteredCreateThread();
          return stalledCreateThreadPromise;
        }
        return origCreateThread(parentChannelId, name, opts);
      });

    const process1Promise = coord1.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: msg
    });
    // Suppress unhandled rejection until we explicitly assert it after Process 2 finishes
    process1Promise.catch(() => {});

    await enteredCreateThreadPromise;

    // Verify intermediate artifact persisted before createThread completed
    expect(fakePaperclip.createIssueCalls).toHaveLength(1);
    expect(fakePaperclip.issues.size).toBe(1);
    expect(discord.threads.size).toBe(0);
    expect(fakePaperclip.wakeupCalls).toHaveLength(0);

    // Process 2 opens SAME SQLite file while Process 1's lease is STILL active (+10s < 30s TTL)
    clock.advanceMs(10_000);
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store2,
      env,
      now: clock.now
    });

    expect(store2.listIncompleteInboundEvents(clock.nowIso())).toHaveLength(0);
    const concurrentAttempt = await coord2.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: msg
    });
    expect(concurrentAttempt.outcome).toBe("duplicate_ignored");
    expect(concurrentAttempt.reason).toBe("locked_by_other");
    expect(fakePaperclip.issues.size).toBe(1);
    expect(discord.threads.size).toBe(0);

    // Advance past 30s lease expiry -> Process 2 runs recoverOnStartup() (recoverIncompleteInboundEvents)
    clock.advanceMs(25_000); // total +35s
    expect(store2.listIncompleteInboundEvents(clock.nowIso())).toHaveLength(1);

    await coord2.recoverOnStartup();

    // Verify ONLY unfinished steps ran: STILL 1 issue (not recreated!), 1 thread, 2 wakeups!
    expect(fakePaperclip.createIssueCalls).toHaveLength(1);
    expect(fakePaperclip.issues.size).toBe(1);
    expect(discord.threads.size).toBe(1);
    expect(fakePaperclip.wakeupCalls).toHaveLength(2);
    expect(fakePaperclip.wakeupCalls.map((w) => w.agentId).sort()).toEqual(
      [TEST_IDS.bots.antigravity.agentId, TEST_IDS.bots.codex.agentId].sort()
    );

    // Stale Process 1 now fails late -> CAS fence MUST NOT overwrite Process 2's completed status!
    releaseStalledCreateThread(new Error("Process 1 died mid-createThread"));
    await expect(process1Promise).rejects.toThrow("Process 1 died mid-createThread");

    const eventKey = `${TEST_IDS.guildId}:${TEST_IDS.parentChannelId}:${msg.id}`;
    expect(store2.getInboundEventLease(eventKey)?.status).toBe("completed");
    expect(store2.listIncompleteInboundEvents(clock.nowIso())).toHaveLength(0);
    createThreadSpy.mockRestore();
  });

  it("P1-01: mid-flight crash after createThread (before wakeups) on real temp SQLite resumes ONLY unfinished wakeups on restart", async () => {
    const dbPath = makeTempDbPath("pdt-p1-01-thread-");
    const clock = createVirtualClock("2026-12-25T10:20:00.000Z");
    const config = createTestConfig({ stateDbPath: dbPath });
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });

    // Process 1: succeeds createIssue + createThread + promoteIssue, crashes BEFORE waking first recipient (codex)
    const store1 = new StateStore(dbPath);
    openStores.push(store1);
    const coord1 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store1,
      env,
      now: clock.now
    });

    const msg: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: TEST_IDS.parentChannelId,
      guildId: TEST_IDS.guildId,
      content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.antigravity.userId}> crash after createThread`,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: [
        { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }
      ],
      timestamp: clock.nowIso()
    };

    fakePaperclip.failNextWakeupForAgent.set(
      TEST_IDS.bots.codex.agentId,
      new Error("Simulated crash right after createThread before wakeups")
    );

    await expect(
      coord1.handleInboundMessage({
        receivedByBot: "paperclip",
        receiverHasMessageContentIntent: true,
        message: msg
      })
    ).rejects.toThrow("Simulated crash right after createThread before wakeups");

    expect(fakePaperclip.createIssueCalls).toHaveLength(1);
    expect(fakePaperclip.issues.size).toBe(1);
    expect(discord.threads.size).toBe(1);
    expect(fakePaperclip.wakeupCalls).toHaveLength(0);

    // Close Process 1 SQLite (simulate full process restart)
    store1.close();

    // Process 2 opens SAME SQLite file and runs startup recovery
    clock.advanceMs(5_000);
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store2,
      env,
      now: clock.now
    });

    await coord2.recoverOnStartup();

    // Still strictly 1 issue, 1 thread, 1 promote, and exact 2 recipient wakeups!
    expect(fakePaperclip.createIssueCalls).toHaveLength(1);
    expect(fakePaperclip.issues.size).toBe(1);
    expect(discord.threads.size).toBe(1);
    expect(fakePaperclip.promoteCalls).toHaveLength(1);
    expect(fakePaperclip.wakeupCalls).toHaveLength(2);
    expect(fakePaperclip.wakeupCalls.map((w) => w.agentId)).toEqual([
      TEST_IDS.bots.codex.agentId,
      TEST_IDS.bots.antigravity.agentId
    ]);

    // Subsequent replay is a complete no-op
    const replay = await coord2.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: msg
    });
    expect(replay.outcome).toBe("duplicate_ignored");
    expect(fakePaperclip.wakeupCalls).toHaveLength(2);
  });

  // ============================================================================
  // P1-02: >500 Outbound Comments, Mid-Pagination Interruption, Deleted Anchor & >100 Inbound Backfill
  // ============================================================================

  it("P1-02: 550 outbound shared comments survive startup recovery and repeated rescans with zero gaps and zero cursor regression", async () => {
    const { fakePaperclip, store, coordinator } = makeHarness();

    const task = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-02-550",
      interactionToken: "tok-550",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "550 outbound pagination test" }
    });
    const issueId = task.issueId!;
    const threadId = task.threadId!;

    const seededIds: string[] = [];
    for (let i = 0; i < 550; i += 1) {
      const c = fakePaperclip.addServerComment(issueId, {
        body: `[share] Outbound comment #${i + 1}`,
        authorAgentId: i % 2 === 0 ? TEST_IDS.bots.antigravity.agentId : TEST_IDS.bots.codex.agentId,
        createdAt: new Date(Date.UTC(2026, 11, 25, 11, 0, 0) + i * 1000).toISOString()
      });
      seededIds.push(c.id);
    }

    await coordinator.recoverOnStartup();
    for (let n = 0; n < 3; n += 1) {
      await coordinator.syncThread(threadId, { forceRescan: true });
    }

    const outboxRows = store.listOutboxForThread(threadId);
    const capturedIds = new Set(outboxRows.map((r) => r.commentId));
    expect(capturedIds.size).toBe(550);
    for (const id of seededIds) {
      expect(capturedIds.has(id)).toBe(true);
    }
    expect(store.getIssueCursor(issueId)?.lastCommentId).toBe(seededIds[549]);
  });

  it("P1-02: mid-pagination interruption on page 3 of 6 + process restart on real temp SQLite resumes from page 2 committed cursor with zero gaps or duplicates", async () => {
    const dbPath = makeTempDbPath("pdt-p1-02-midpage-");
    const clock = createVirtualClock("2026-12-25T11:30:00.000Z");
    const config = createTestConfig({ stateDbPath: dbPath });
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });

    const store1 = new StateStore(dbPath);
    openStores.push(store1);
    const coord1 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store1,
      env,
      now: clock.now
    });

    const task = await coord1.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-02-mid",
      interactionToken: "tok-mid",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Mid-pagination crash recovery" }
    });
    const issueId = task.issueId!;
    const threadId = task.threadId!;

    const seededIds: string[] = [];
    for (let i = 0; i < 550; i += 1) {
      const c = fakePaperclip.addServerComment(issueId, {
        body: `[share] Paginated item #${i + 1}`,
        authorAgentId: TEST_IDS.bots.codex.agentId,
        createdAt: new Date(Date.UTC(2026, 11, 25, 12, 0, 0) + i * 1000).toISOString()
      });
      seededIds.push(c.id);
    }

    // Fail on the 3rd forward page (after pages 1 & 2 have committed comments 1..200)
    let forwardCallCount = 0;
    fakePaperclip.listCommentsInterceptor = (_id, opts) => {
      if (opts.order === "asc") {
        forwardCallCount += 1;
        if (forwardCallCount === 3) {
          throw new Error("Simulated HTTP 502 mid-pagination on page 3 of 6");
        }
      }
    };

    await expect(coord1.syncThread(threadId, { forceRescan: false })).rejects.toThrow(
      "Simulated HTTP 502 mid-pagination on page 3 of 6"
    );

    // Verify page 1 & page 2 were durably committed atomically with cursor at #200!
    expect(store1.listOutboxForThread(threadId)).toHaveLength(200);
    expect(store1.getIssueCursor(issueId)?.lastCommentId).toBe(seededIds[199]);

    // Simulate process death & restart on SAME temp SQLite DB
    store1.close();
    fakePaperclip.listCommentsInterceptor = null;
    fakePaperclip.listCommentsCalls.length = 0;

    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store2,
      env,
      now: clock.now
    });

    await coord2.recoverOnStartup();

    // First forward listComments call on resume MUST start directly from committed page 2 cursor (#200)!
    const firstResumeCall = fakePaperclip.listCommentsCalls.find(
      (c) => c.issueId === issueId && c.options?.order === "asc"
    );
    expect(firstResumeCall?.options?.afterCommentId).toBe(seededIds[199]);

    const finalOutbox = store2.listOutboxForThread(threadId);
    const uniqueIds = new Set(finalOutbox.map((r) => r.commentId));
    expect(finalOutbox).toHaveLength(550);
    expect(uniqueIds.size).toBe(550);
    expect(store2.getIssueCursor(issueId)?.lastCommentId).toBe(seededIds[549]);
  });

  it("P1-02: deleted cursor anchor (Paperclip innerJoin CTE returns []) recovers all 370 comments contiguously without missing intermediate gap beyond rescanWindowSize", async () => {
    const { fakePaperclip, store, coordinator } = makeHarness();

    const task = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-02-anchor",
      interactionToken: "tok-anchor",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Deleted cursor anchor recovery" }
    });
    const issueId = task.issueId!;
    const threadId = task.threadId!;

    const first250Ids: string[] = [];
    for (let i = 0; i < 250; i += 1) {
      const c = fakePaperclip.addServerComment(issueId, {
        body: `[share] Initial comment #${i + 1}`,
        authorAgentId: TEST_IDS.bots.antigravity.agentId,
        createdAt: new Date(Date.UTC(2026, 11, 25, 13, 0, 0) + i * 1000).toISOString()
      });
      first250Ids.push(c.id);
    }

    await coordinator.syncThread(threadId);
    expect(store.listOutboxForThread(threadId)).toHaveLength(250);
    const anchorId = first250Ids[249]!;
    expect(store.getIssueCursor(issueId)?.lastCommentId).toBe(anchorId);

    // Hard-delete the EXACT anchor comment referenced by last_comment_id, then add 120 newer comments (> rescanWindowSize=50!)
    fakePaperclip.deleteServerComment(issueId, anchorId, { hardDelete: true });
    const next120Ids: string[] = [];
    for (let i = 0; i < 120; i += 1) {
      const c = fakePaperclip.addServerComment(issueId, {
        body: `[share] Post-deletion comment #${251 + i}`,
        authorAgentId: TEST_IDS.bots.codex.agentId,
        createdAt: new Date(Date.UTC(2026, 11, 25, 13, 10, 0) + i * 1000).toISOString()
      });
      next120Ids.push(c.id);
    }

    // Confirm Paperclip CTE returns [] when queried with deleted anchor
    expect(
      await fakePaperclip.listComments(issueId, {
        afterCommentId: anchorId,
        order: "asc",
        limit: 100
      })
    ).toEqual([]);

    // Recovery rescan detects newer comments, walks contiguously from start, captures ALL 370 with zero duplicates!
    await coordinator.syncThread(threadId, { forceRescan: true });

    const outbox = store.listOutboxForThread(threadId);
    const uniqueIds = new Set(outbox.map((r) => r.commentId));
    expect(outbox).toHaveLength(370);
    expect(uniqueIds.size).toBe(370);
    for (const id of [...first250Ids, ...next120Ids]) {
      expect(uniqueIds.has(id)).toBe(true);
    }
    expect(store.getIssueCursor(issueId)?.lastCommentId).toBe(next120Ids[119]);
  });

  it("P1-02: Discord inbound thread history backfill pages >100 messages (235 missed authorized human messages across 100+100+35 pages) in ascending snowflake order with monotonic watermark", async () => {
    const { clock, fakePaperclip, discord, store, coordinator } = makeHarness();

    const task = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-02-inbound-235",
      interactionToken: "tok-in235",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Inbound 235-message backfill test" }
    });
    const issueId = task.issueId!;
    const threadId = task.threadId!;

    // Establish baseline watermark right before offline gap so offline window starts cleanly after it
    const baselineMsgId = discord.nextSnowflake();
    const baselineMsg: DiscordMessage = {
      id: baselineMsgId,
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "Baseline message before outage",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: clock.nowIso()
    };
    discord.seedMessageInChannel(baselineMsg);
    await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: baselineMsg
    });
    expect(store.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(
      baselineMsgId
    );
    // R3-05: live Gateway processing does NOT advance the dedicated REST scan cursor
    expect(store.getThreadBindingByThreadId(threadId)?.lastRestScannedDiscordMessageId).toBeNull();

    // Seed 235 missed authorized human messages posted while offline
    const missedIds: string[] = [];
    for (let i = 1; i <= 235; i += 1) {
      const id = discord.nextSnowflake();
      missedIds.push(id);
      discord.seedMessageInChannel({
        id,
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: `Offline human update #${i}`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        timestamp: new Date(Date.UTC(2026, 11, 25, 14, 0, 0) + i * 1000).toISOString()
      });
    }

    discord.restCalls.length = 0;
    const backfilledCount = await coordinator.backfillInboundThreads();
    expect(backfilledCount).toBe(235);

    // R3-05: First REST scan starts at `after: "0"` (thread has 1 task-announce + 1 baseline + 235 missed = 237 msgs)
    // and walks strictly 3 pages (100 + 100 + 37) with ascending `after` cursors while deduplicating `baselineMsg`!
    const listCalls = discord.restCalls.filter(
      (c) => c.operation === "listChannelMessages" && c.channelId === threadId
    );
    expect(listCalls).toHaveLength(3);
    expect(listCalls[0]!.query).toEqual({ after: "0", limit: 100 });
    expect(listCalls[1]!.query).toEqual({ after: missedIds[97], limit: 100 });
    expect(listCalls[2]!.query).toEqual({ after: missedIds[197], limit: 100 });

    // Verify all 235 messages written to Paperclip in strict ascending snowflake order (0 duplicates for baselineMsg)
    const humanComments = (fakePaperclip.commentsByIssue.get(issueId) ?? []).filter(
      (c) => c.kvLabels?.pdt_source === "discord_human"
    );
    expect(humanComments).toHaveLength(236); // 1 baseline + 235 backfilled
    for (let i = 1; i <= 235; i += 1) {
      expect(humanComments[i]!.body).toContain(`Offline human update #${i}`);
    }

    // Both watermarks advanced monotonically to message #235; follow-up backfill starts from committed REST cursor!
    expect(store.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(
      missedIds[234]
    );
    expect(store.getThreadBindingByThreadId(threadId)?.lastRestScannedDiscordMessageId).toBe(
      missedIds[234]
    );

    discord.restCalls.length = 0;
    expect(await coordinator.backfillInboundThreads()).toBe(0);
    const followUpListCalls = discord.restCalls.filter(
      (c) => c.operation === "listChannelMessages" && c.channelId === threadId
    );
    expect(followUpListCalls).toHaveLength(1);
    expect(followUpListCalls[0]!.query).toEqual({ after: missedIds[234], limit: 100 });
  });

  // ============================================================================
  // P1-03: Automatic Production Polling Approval Trigger
  // ============================================================================

  it("P1-03: automatic polling emits 1 SHA-bound approval card, deduplicates across real SQLite restart, invalidates & re-emits on SHA change, and invalidates on expiry/cancel/complete", async () => {
    const dbPath = makeTempDbPath("pdt-p1-03-approval-");
    const clock = createVirtualClock("2026-12-25T15:00:00.000Z");
    const config = createTestConfig({ stateDbPath: dbPath, approvalTtlSeconds: 180 });
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });

    const store1 = new StateStore(dbPath);
    openStores.push(store1);
    const coord1 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store1,
      env,
      now: clock.now
    });

    const task = await coord1.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-03-dev",
      interactionToken: "tok-03",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Automatic approval trigger test" }
    });
    const issueId = task.issueId!;
    const threadId = task.threadId!;

    // Normal develop handoff + reviewer approve (NEVER calling postApprovalCard manually!)
    fakePaperclip.submitDeveloperForReview(
      issueId,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Ready for review base_sha=1111111 head_sha=aaaa111"
    );
    const approvalIssue = fakePaperclip.submitReviewerDecision(
      issueId,
      TEST_IDS.bots.codex.agentId,
      "approve",
      "[share] Code review passed"
    );
    const stageId = approvalIssue.executionState!.currentStageId!;
    const stageAttemptId = approvalIssue.executionState!.currentStageAttemptId!;

    await coord1.syncAllThreads();
    await coord1.drainOutbox();

    const getApprovalCardCalls = () =>
      discord.restCalls.filter(
        (c) =>
          c.operation === "postMessage" &&
          c.channelId === threadId &&
          JSON.stringify(c.payload?.components ?? []).includes("pdt:approval:")
      );

    expect(getApprovalCardCalls()).toHaveLength(1);
    const card1Call = getApprovalCardCalls()[0]!;
    expect(card1Call.payload?.content).toContain("aaaa111");
    expect(card1Call.payload?.content).toContain(stageId);
    expect(card1Call.payload?.content).toContain(stageAttemptId);

    const card1CustomId = card1Call.payload!.components![0]!.components[0]!.custom_id!;
    const card1Nonce = card1CustomId.replace("pdt:approval:", "");
    const card1Record = store1.getApprovalChallenge(card1Nonce)!;
    expect(card1Record.createdBySync).toBe(true);
    expect(card1Record.discordMessageId).toBeTruthy();
    expect(card1Record.candidateSha).toBe("aaaa111");

    // Process restart on real temp SQLite + repeated syncAllThreads() -> still strictly 1 card!
    store1.close();
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store: store2,
      env,
      now: clock.now
    });

    for (let i = 0; i < 3; i += 1) {
      await coord2.syncAllThreads();
      await coord2.drainOutbox();
    }
    expect(getApprovalCardCalls()).toHaveLength(1);

    // Developer pushes a new candidate head_sha -> R2-1 enforces re-review gate:
    // old card1 (aaaa111) is invalidated AND 0 unreviewed cards are emitted for bbbb222!
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Pushed follow-up commit base_sha=1111111 head_sha=bbbb222",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    await coord2.syncAllThreads();
    await coord2.drainOutbox();

    expect(getApprovalCardCalls()).toHaveLength(1);
    expect(store2.getThreadBindingByThreadId(threadId)?.candidateHeadSha).toBe("bbbb222");
    expect(store2.getThreadBindingByThreadId(threadId)?.reviewedHeadSha).toBeNull();
    expect(store2.listOpenApprovalChallengesForIssue(issueId)).toHaveLength(0);
    expect(
      discord
        .getChannelMessages(threadId)
        .some(
          (m) =>
            m.author.id === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("暂缓发出人工验收卡") &&
            m.content.includes("重新审查") &&
            m.content.includes("bbbb222")
        )
    ).toBe(true);

    // Clicking old card1 button fails closed with sha_mismatch!
    const oldClick = await coord2.handleInteraction({
      kind: "component",
      interactionId: "ix-p1-03-old-sha",
      interactionToken: "tok-old",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: card1Record.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: card1CustomId
    });
    expect(oldClick.ok).toBe(false);
    expect(oldClick.reason).toBe("sha_mismatch");

    // Reviewer genuinely re-reviews & approves bbbb222 -> syncAllThreads automatically emits card2 for bbbb222!
    fakePaperclip.submitReviewerDecision(
      issueId,
      TEST_IDS.bots.codex.agentId,
      "approve",
      "[share] Re-reviewed follow-up commit bbbb222 and approved"
    );
    await coord2.syncAllThreads();
    await coord2.drainOutbox();

    expect(getApprovalCardCalls()).toHaveLength(2);
    const card2Call = getApprovalCardCalls()[1]!;
    expect(card2Call.payload?.content).toContain("bbbb222");
    expect(store2.getThreadBindingByThreadId(threadId)?.reviewedHeadSha).toBe("bbbb222");
    const card2CustomId = card2Call.payload!.components![0]!.components[0]!.custom_id!;
    const card2Nonce = card2CustomId.replace("pdt:approval:", "");

    // TTL expiry -> clicking card2 fails closed with expired!
    clock.advanceMs(185_000);
    const expiredClick = await coord2.handleInteraction({
      kind: "component",
      interactionId: "ix-p1-03-expired",
      interactionToken: "tok-exp",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: store2.getApprovalChallenge(card2Nonce)!.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: card2CustomId
    });
    expect(expiredClick.ok).toBe(false);
    expect(expiredClick.reason).toBe("expired");

    // Re-sync while stage is still pending re-emits a fresh unexpired card (card3),
    // then cancelling the issue automatically invalidates card3!
    await coord2.syncAllThreads();
    await coord2.drainOutbox();
    expect(getApprovalCardCalls()).toHaveLength(3);
    const card3Nonce = getApprovalCardCalls()[2]!.payload!.components![0]!.components[0]!.custom_id!.replace(
      "pdt:approval:",
      ""
    );
    expect(store2.listOpenApprovalChallengesForIssue(issueId).length).toBeGreaterThan(0);

    // Stage cancelled -> syncAllThreads automatically invalidates all open challenges!
    fakePaperclip.issues.get(issueId)!.status = "cancelled";
    await coord2.syncAllThreads();
    expect(store2.listOpenApprovalChallengesForIssue(issueId)).toHaveLength(0);
    expect(store2.getApprovalChallenge(card3Nonce)?.consumedAt).not.toBeNull();
    expect(getApprovalCardCalls()).toHaveLength(3);

    // Also verify stage completion ("done") automatically invalidates open challenges on a second task
    const task2 = await coord2.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-03-done",
      interactionToken: "tok-done",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Stage completion invalidation" }
    });
    fakePaperclip.submitDeveloperForReview(
      task2.issueId!,
      TEST_IDS.bots.antigravity.agentId,
      "[share] base_sha=1111111 head_sha=cccc333"
    );
    fakePaperclip.submitReviewerDecision(
      task2.issueId!,
      TEST_IDS.bots.codex.agentId,
      "approve",
      "[share] LGTM"
    );
    await coord2.syncAllThreads();
    await coord2.drainOutbox();
    expect(store2.listOpenApprovalChallengesForIssue(task2.issueId!).length).toBe(2);

    fakePaperclip.issues.get(task2.issueId!)!.status = "done";
    await coord2.syncAllThreads();
    expect(store2.listOpenApprovalChallengesForIssue(task2.issueId!)).toHaveLength(0);
  });

  it("P1-03: missing trusted candidateSha or unmapped human approver fails closed (0 approval cards, safe notice posted once, zero admin/bot forgery)", async () => {
    // Sub-case A: Missing trusted candidateSha
    {
      const { fakePaperclip, discord, coordinator } = makeHarness();
      const task = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-p1-03-nosha",
        interactionToken: "tok-nosha",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "Missing SHA fail-closed" }
      });

      fakePaperclip.submitDeveloperForReview(
        task.issueId!,
        TEST_IDS.bots.antigravity.agentId,
        "[share] Completed implementation (forgot to include git commit SHA)"
      );
      fakePaperclip.submitReviewerDecision(
        task.issueId!,
        TEST_IDS.bots.codex.agentId,
        "approve",
        "[share] Looks good"
      );

      for (let i = 0; i < 2; i += 1) {
        await coordinator.syncAllThreads();
        await coordinator.drainOutbox();
      }

      const approvalCards = discord.restCalls.filter(
        (c) =>
          c.operation === "postMessage" &&
          c.channelId === task.threadId &&
          JSON.stringify(c.payload?.components ?? []).includes("pdt:approval:")
      );
      expect(approvalCards).toHaveLength(0);
      expect(fakePaperclip.humanDecisions).toHaveLength(0);

      const missingShaNotices = discord
        .getChannelMessages(task.threadId!)
        .filter((m) => m.content.includes("暂缓发出人工验收卡") && m.content.includes("head_sha"));
      expect(missingShaNotices).toHaveLength(1);
    }

    // Sub-case B: Unmapped human approver (Paperclip target user is NOT in allowlisted humanUserMap)
    {
      const { fakePaperclip, discord, coordinator } = makeHarness();
      const task = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-p1-03-unmapped",
        interactionToken: "tok-unm",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "Unmapped human fail-closed" }
      });

      fakePaperclip.submitDeveloperForReview(
        task.issueId!,
        TEST_IDS.bots.antigravity.agentId,
        "[share] base_sha=1111111 head_sha=dddd444"
      );
      fakePaperclip.submitReviewerDecision(
        task.issueId!,
        TEST_IDS.bots.codex.agentId,
        "approve",
        "[share] Approved"
      );

      // Re-target the approval stage to a Paperclip user without a Discord humanUserMap entry
      const liveIssue = fakePaperclip.issues.get(task.issueId!)!;
      liveIssue.assigneeUserId = TEST_IDS.secondPaperclipUserId;
      liveIssue.executionState!.currentParticipant = {
        type: "user",
        userId: TEST_IDS.secondPaperclipUserId
      };
      const approvalStage = liveIssue.executionPolicy!.stages.find((s) => s.type === "approval")!;
      approvalStage.participants = [{ type: "user", userId: TEST_IDS.secondPaperclipUserId }];

      for (let i = 0; i < 2; i += 1) {
        await coordinator.syncAllThreads();
        await coordinator.drainOutbox();
      }

      const approvalCards = discord.restCalls.filter(
        (c) =>
          c.operation === "postMessage" &&
          c.channelId === task.threadId &&
          JSON.stringify(c.payload?.components ?? []).includes("pdt:approval:")
      );
      expect(approvalCards).toHaveLength(0);
      expect(fakePaperclip.humanDecisions).toHaveLength(0);

      const unmappedNotices = discord
        .getChannelMessages(task.threadId!)
        .filter(
          (m) =>
            m.author.id === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("禁止代签") &&
            m.content.includes("#25976")
        );
      expect(unmappedNotices).toHaveLength(1);
    }
  });

  // ============================================================================
  // P1-04: Paperclip v2026.1221.0 Wakeup HTTP Contract & Non-Clobbering Multi-Agent Dispatch
  // ============================================================================

  it("P1-04: verifies wire-level payload.issueId (never top-level), 202 skipped reasons, and all 5 distinct receipt states including GET /api/heartbeat-runs/:runId queued vs running", async () => {
    const fakeServer = new FakePaperclipServer();
    const client = new PaperclipHttpClient({
      baseUrl: "http://127.0.0.1:3100",
      boardToken: TEST_IDS.boardToken,
      fetchImpl: fakeServer.createFetchHandler()
    });

    const created = await client.createIssue({
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.projectId,
      title: "P1-04 wire contract check",
      description: "Verify wakeup payload & receipts",
      status: "todo",
      idempotencyKey: "p1-04-wire-1",
      assigneeAgentId: TEST_IDS.bots.antigravity.agentId
    });
    const issueId = created.issue.id;

    // 1. wakeAgent sends payload.issueId (NEVER top-level issueId) and does NOT overwrite assigneeAgentId!
    const wakeAccepted = await client.wakeAgent(issueId, TEST_IDS.bots.codex.agentId, {
      reason: "wire_check"
    });
    const wakeReq = fakeServer.httpRequests.find(
      (r) => r.method === "POST" && r.url.includes(`/api/agents/${TEST_IDS.bots.codex.agentId}/wakeup`)
    )!;
    const wakeBody = wakeReq.body as Record<string, unknown>;
    expect(wakeBody.issueId).toBeUndefined();
    expect((wakeBody.payload as Record<string, unknown>)?.issueId).toBe(issueId);

    // Confirm fakePaperclip HTTP route strictly rejects top-level issueId without payload.issueId (matching upstream Zod stripping!)
    const rawLegacyRes = await fakeServer.createFetchHandler()(
      `http://127.0.0.1:3100/api/agents/${TEST_IDS.bots.codex.agentId}/wakeup`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${TEST_IDS.boardToken}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ issueId, reason: "legacy_top_level_must_skip" })
      }
    );
    expect(rawLegacyRes.status).toBe(202);
    expect(await rawLegacyRes.json()).toEqual({
      status: "skipped",
      reason: "task_required",
      issueId: null,
      executionRunId: null
    });

    // Confirm PaperclipHttpClient fails closed on HTTP 202 without a valid run ID
    const empty202Client = new PaperclipHttpClient({
      baseUrl: "http://127.0.0.1:3100",
      boardToken: TEST_IDS.boardToken,
      fetchImpl: async () => Response.json({ status: "queued" }, { status: 202 })
    });
    const empty202Receipt = await empty202Client.wakeAgent(issueId, TEST_IDS.bots.codex.agentId);
    expect(empty202Receipt.accepted).toBe(false);
    expect(empty202Receipt.skipped).toBe(true);
    expect(empty202Receipt.woken).toBe(false);
    expect(empty202Receipt.runningConfirmed).toBe(false);

    // Verify all 5 distinct receipt states on accepted wakeAgent
    expect(wakeAccepted.requested).toBe(true);
    expect(wakeAccepted.assigned).toBe(false);
    expect(wakeAccepted.accepted).toBe(true);
    expect(wakeAccepted.skipped).toBe(false);
    expect(wakeAccepted.skipReason).toBeNull();
    expect(wakeAccepted.runningConfirmed).toBe(false);
    expect(wakeAccepted.woken).toBe(true);
    expect(wakeAccepted.runId).toBeTruthy();
    // Root assignee remained Antigravity (not clobbered by waking Codex!)
    expect((await client.getIssue(issueId)).assigneeAgentId).toBe(TEST_IDS.bots.antigravity.agentId);

    // 2. Live heartbeat-run confirmation: queued -> false, running -> true!
    const runQueued = await client.getHeartbeatRun(wakeAccepted.runId!);
    expect(runQueued?.status).toBe("queued");
    expect(isHeartbeatRunConfirmedRunning(runQueued)).toBe(false);

    fakeServer.setHeartbeatRunStatus(wakeAccepted.runId!, "running");
    const runRunning = await client.getHeartbeatRun(wakeAccepted.runId!);
    expect(runRunning?.status).toBe("running");
    expect(isHeartbeatRunConfirmedRunning(runRunning)).toBe(true);

    // 3. All 3 HTTP 202 skipped reasons must fail closed with woken:false, accepted:false, skipped:true!
    for (const reason of [
      "wakeup_skipped",
      "task_required",
      "issue_execution_deferred"
    ] as const) {
      fakeServer.configureNextWakeupSkip(TEST_IDS.bots.codex.agentId, {
        reason,
        blockingRunId: reason === "issue_execution_deferred" ? wakeAccepted.runId : null,
        blockingAgentId:
          reason === "issue_execution_deferred" ? TEST_IDS.bots.antigravity.agentId : null
      });
      const skipReceipt = await client.wakeAgent(issueId, TEST_IDS.bots.codex.agentId, {
        reason: `test_${reason}`
      });
      expect(skipReceipt.requested).toBe(true);
      expect(skipReceipt.assigned).toBe(false);
      expect(skipReceipt.accepted).toBe(false);
      expect(skipReceipt.skipped).toBe(true);
      expect(skipReceipt.skipReason).toBe(reason);
      expect(skipReceipt.runningConfirmed).toBe(false);
      expect(skipReceipt.woken).toBe(false);
      expect(skipReceipt.runId).toBeNull();
    }

    // 4. assignAndWake sets assigned:true while still requiring payload.issueId and reporting runningConfirmed:false
    const assignedReceipt = await client.assignAndWake(issueId, TEST_IDS.bots.codex.agentId, {
      reason: "explicit_single_assign"
    });
    expect(assignedReceipt.requested).toBe(true);
    expect(assignedReceipt.assigned).toBe(true);
    expect(assignedReceipt.accepted).toBe(true);
    expect(assignedReceipt.skipped).toBe(false);
    expect(assignedReceipt.runningConfirmed).toBe(false);
    expect(assignedReceipt.woken).toBe(true);
    expect((await client.getIssue(issueId)).assigneeAgentId).toBe(TEST_IDS.bots.codex.agentId);
  });

  it("P1-04: multi-agent discuss over HTTP never overwrites root assigneeAgentId, auto-delegates deferred Participant 2 via POST /api/issues/:id/children, and rolls up child [share] comment into parent Discord thread", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness({
      useHttpPaperclip: true
    });
    // Enable real Paperclip v2026.1221.0 single-run issue execution lock!
    fakePaperclip.deferConcurrentExecutionOnSameIssue = true;

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-04-discuss",
      interactionToken: "tok-04-d",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: {
        project: "demo",
        mode: "discuss",
        request: "Evaluate native child-issue multi-agent dispatch"
      }
    });
    expect(created.ok).toBe(true);
    const rootIssueId = created.issueId!;
    const threadId = created.threadId!;

    // 1. Root issue assigneeAgentId MUST NOT be sequentially clobbered across participants!
    expect(fakePaperclip.issues.get(rootIssueId)?.assigneeAgentId).toBeNull();
    const rootAssigneePatches = fakePaperclip.assigneePatchCalls.filter(
      (p) => p.issueId === rootIssueId
    );
    expect(rootAssigneePatches).toHaveLength(0);

    // 2. Participant 2 (Codex) hit issue_execution_deferred -> auto-delegated via POST /api/issues/:id/children!
    expect(
      fakePaperclip.httpRequests.some(
        (r) => r.method === "POST" && r.url.endsWith(`/api/issues/${rootIssueId}/children`)
      )
    ).toBe(true);
    const children = await fakePaperclip.listChildIssues(rootIssueId, TEST_IDS.companyId);
    expect(children).toHaveLength(1);
    const codexChild = children[0]!;
    expect(codexChild.parentId).toBe(rootIssueId);
    expect(codexChild.assigneeAgentId).toBe(TEST_IDS.bots.codex.agentId);

    // 3. Every wakeup request used payload.issueId (never top-level issueId), and GET /api/heartbeat-runs/:runId was queried
    const wakeReqs = fakePaperclip.httpRequests.filter(
      (r) => r.method === "POST" && r.url.includes("/wakeup")
    );
    expect(wakeReqs.length).toBeGreaterThanOrEqual(3); // P1 root + P2 deferred root + P2 delegated child
    for (const req of wakeReqs) {
      const body = req.body as Record<string, unknown>;
      expect(body.issueId).toBeUndefined();
      expect((body.payload as Record<string, unknown>)?.issueId).toBeTruthy();
    }
    expect(
      fakePaperclip.httpRequests.some(
        (r) => r.method === "GET" && r.url.includes("/api/heartbeat-runs/")
      )
    ).toBe(true);

    // Verify audit log recorded honest queued (runningConfirmed=false) state on initial queued runs
    const wakeupAudits = store
      .listAuditLogs({ limit: 50 })
      .filter((a) => a.action === "agent_wakeup_dispatched");
    expect(wakeupAudits.some((a) => a.outcome === "accepted_queued")).toBe(true);
    const codexAudit = wakeupAudits.find(
      (a) => JSON.parse(a.detailJson).delegatedChildIssueId === codexChild.id
    )!;
    expect(codexAudit).toBeDefined();
    expect(JSON.parse(codexAudit.detailJson).runningConfirmed).toBe(false);

    // 4. Antigravity replies on root issue, Codex replies on its delegated child issue -> BOTH roll up cleanly into parent Discord thread!
    fakePaperclip.addServerComment(rootIssueId, {
      body: "[share] Antigravity root proposal: use WAL mode",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    fakePaperclip.addServerComment(codexChild.id, {
      body: "[share] Codex child-issue counter-analysis: bound checkpoint interval",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });

    // Also mark next wakeup runs as "running" to verify live runningConfirmed: true on Round 2!
    fakePaperclip.defaultWakeupRunStatus = "running";

    await coordinator.syncAllThreads();
    await coordinator.drainOutbox();

    const threadMsgs = discord.getChannelMessages(threadId);
    const agyMsg = threadMsgs.find((m) => m.content.includes("Antigravity root proposal"));
    const codexChildMsg = threadMsgs.find((m) =>
      m.content.includes("Codex child-issue counter-analysis")
    );
    expect(agyMsg?.author.id).toBe(TEST_IDS.bots.antigravity.userId);
    expect(codexChildMsg?.author.id).toBe(TEST_IDS.bots.codex.userId);
    expect(codexChildMsg?.content).toContain(codexChild.identifier!);
    expect(codexChildMsg?.content).toContain("子任务");

    // Round 2 advanced and REUSED Codex's existing delegated child issue (no duplicate child created!)
    expect(store.getThreadBindingByThreadId(threadId)?.discussRound).toBe(2);
    expect(await fakePaperclip.listChildIssues(rootIssueId, TEST_IDS.companyId)).toHaveLength(1);
    const round2Audits = store
      .listAuditLogs({ limit: 50 })
      .filter((a) => a.action === "agent_wakeup_dispatched" && a.outcome === "running_confirmed");
    expect(round2Audits.length).toBeGreaterThanOrEqual(2);
  });

  // ============================================================================
  // P1-05: Paperclip v2026.1221.0 Pause/Resume Tree-Control HTTP Contract
  // ============================================================================

  it("P1-05: handles external pause hold, inherited ancestor pause release against rootIssueId, and partial release wakeFailures (BOTH message and error fields) over real HTTP", async () => {
    const { fakePaperclip, paperclip, discord, store, coordinator } = makeHarness({
      useHttpPaperclip: true
    });

    const task = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-base",
      interactionToken: "tok-05-b",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Tree control contract verification" }
    });
    const issueId = task.issueId!;
    const threadId = task.threadId!;

    // 1. External pause created directly in Paperclip (adapter never called /pause, binding.activeHoldId is null)
    const extHoldId = fakePaperclip.configureExternalPauseHold(issueId, {
      holdId: "hold-ext-root-1",
      isRoot: true,
      reason: "Paused directly in Paperclip UI"
    });
    expect(store.getThreadBindingByThreadId(threadId)?.activeHoldId).toBeNull();

    const extState = await paperclip.getTreeControlState(issueId);
    expect(extState.paused).toBe(true);
    expect(extState.activeHoldId).toBe(extHoldId);
    expect(extState.activePauseHold?.isRoot).toBe(true);

    const statusExt = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-status-ext",
      interactionToken: "tok-st-ext",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "status",
      options: {}
    });
    expect(statusExt.ok).toBe(true);
    expect(
      discord.interactionResponses.find((r) => r.interactionId === "ix-p1-05-status-ext")?.content
    ).toContain(extHoldId);

    const resumeExt = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-resume-ext",
      interactionToken: "tok-res-ext",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeExt.ok).toBe(true);
    const resumeExtReply = discord.interactionResponses.find(
      (r) => r.interactionId === "ix-p1-05-resume-ext"
    )!;
    expect(resumeExtReply.content).toContain("released=true");
    expect(resumeExtReply.content).toContain("runningConfirmed=false");
    expect((await paperclip.getTreeControlState(issueId)).paused).toBe(false);

    // 2. Inherited ancestor pause (`isRoot: false`, `rootIssueId: ancestor-1`) -> `/resume` MUST target `ancestor-1`!
    const ancestor = await fakePaperclip.createIssue({
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.projectId,
      title: "Ancestor epic issue",
      description: "Parent tree root",
      status: "todo",
      idempotencyKey: "p1-05-ancestor-1"
    });
    const ancestorHoldId = fakePaperclip.configureExternalPauseHold(issueId, {
      holdId: "hold-ancestor-99",
      rootIssueId: ancestor.issue.id,
      isRoot: false,
      reason: "Ancestor paused by operator"
    });

    const ancState = await paperclip.getTreeControlState(issueId);
    expect(ancState.paused).toBe(true);
    expect(ancState.activeHoldId).toBe(ancestorHoldId);
    expect(ancState.isRootHold).toBe(false);
    expect(ancState.holdRootIssueId).toBe(ancestor.issue.id);

    const statusAnc = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-status-anc",
      interactionToken: "tok-st-anc",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "status",
      options: {}
    });
    expect(statusAnc.ok).toBe(true);
    expect(
      discord.interactionResponses.find((r) => r.interactionId === "ix-p1-05-status-anc")?.content
    ).toContain(ancestor.issue.id);

    fakePaperclip.httpRequests.length = 0;
    const resumeAnc = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-resume-anc",
      interactionToken: "tok-res-anc",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeAnc.ok).toBe(true);

    // MUST have sent release POST against ancestor's rootIssueId, NOT the child issueId!
    expect(
      fakePaperclip.httpRequests.some(
        (r) =>
          r.method === "POST" &&
          r.url.endsWith(`/api/issues/${ancestor.issue.id}/tree-holds/${ancestorHoldId}/release`)
      )
    ).toBe(true);
    expect(
      fakePaperclip.httpRequests.some(
        (r) =>
          r.method === "POST" &&
          r.url.endsWith(`/api/issues/${issueId}/tree-holds/${ancestorHoldId}/release`)
      )
    ).toBe(false);

    const resumeAncReply = discord.interactionResponses.find(
      (r) => r.interactionId === "ix-p1-05-resume-anc"
    )!;
    expect(resumeAncReply.content).toContain("祖先挂起");
    expect(resumeAncReply.content).toContain(ancestor.issue.id);
    expect(resumeAncReply.content).toContain("runningConfirmed=false");

    // 3a. Partial release with upstream `message` field in `wakeFailures`
    fakePaperclip.configurePauseRuns(issueId, { runs: [], uncertainRunIds: [] });
    await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-pause-wf1",
      interactionToken: "tok-p-wf1",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: { reason: "Pause before upstream message wakeFailure" }
    });
    fakePaperclip.configureReleaseWakeFailures(issueId, [
      { issueId, message: "agent_runner_disconnected" }
    ]);

    const resumeWfMessage = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-resume-wf1",
      interactionToken: "tok-r-wf1",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeWfMessage.ok).toBe(true);
    expect(resumeWfMessage.reason).toBe("released_with_wake_failures");

    const wf1Reply = discord.interactionResponses.find(
      (r) => r.interactionId === "ix-p1-05-resume-wf1"
    )!;
    expect(wf1Reply.content).toContain("released=true");
    expect(wf1Reply.content).toContain("wokeAgents=false");
    expect(wf1Reply.content).toContain("agent_runner_disconnected");
    expect(wf1Reply.content).toContain("runningConfirmed=false");
    expect(wf1Reply.content).toContain("尚未确认实际运行");

    // 3b. Partial release with `error` field in `wakeFailures` (wire-level + /resume)
    const hold2 = await paperclip.pauseIssueTree(issueId, "Pause before error wakeFailure");
    fakePaperclip.configureReleaseWakeFailures(issueId, [
      { issueId, error: "agent_quota_exhausted" }
    ]);
    const releaseWire = await paperclip.releaseIssueTreeHold(issueId, hold2.holdId, {
      wakeAgents: true
    });
    expect(releaseWire.released).toBe(true);
    expect(releaseWire.wakeRequested).toBe(true);
    expect(releaseWire.wokeAgents).toBe(false);
    expect(releaseWire.runningConfirmed).toBe(false);
    expect(releaseWire.wakeFailures).toEqual([
      { issueId, error: "agent_quota_exhausted" }
    ]);

    // Also verify `error`-field wakeFailures end-to-end through `/resume`!
    await paperclip.pauseIssueTree(issueId, "Pause before /resume error wakeFailure");
    fakePaperclip.configureReleaseWakeFailures(issueId, [
      { issueId, error: "runner_pool_saturated" }
    ]);
    const resumeWfError = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-p1-05-resume-wf2",
      interactionToken: "tok-r-wf2",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeWfError.ok).toBe(true);
    expect(resumeWfError.reason).toBe("released_with_wake_failures");
    const wf2Reply = discord.interactionResponses.find(
      (r) => r.interactionId === "ix-p1-05-resume-wf2"
    )!;
    expect(wf2Reply.content).toContain("released=true");
    expect(wf2Reply.content).toContain("wokeAgents=false");
    expect(wf2Reply.content).toContain("runner_pool_saturated");
    expect(wf2Reply.content).toContain("runningConfirmed=false");
  });
});
