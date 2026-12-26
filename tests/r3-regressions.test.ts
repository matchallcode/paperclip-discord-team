import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketShardEvents } from "@discordjs/ws";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runCliStart } from "../src/cli.js";
import { TeamCoordinator } from "../src/coordinator.js";
import { isFormalReviewApprovalComment } from "../src/coordinator-context.js";
import {
  DiscordApiError,
  DiscordGatewaySession,
  DiscordMultiBotClient
} from "../src/discord-client.js";
import { PaperclipApiError, PaperclipHttpClient } from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import type { AdapterConfig, DiscordMessage, PaperclipComment } from "../src/types.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import {
  createTestBotTokens,
  createTestConfig,
  createTestEnv,
  createVirtualClock,
  TEST_IDS
} from "./helpers/fixtures.js";

const actor = TEST_IDS.bots.codex;
const developer = TEST_IDS.bots.antigravity;

class PendingGatewayManager extends EventEmitter {
  public destroyed = false;

  async connect(): Promise<void> {
    await new Promise<void>(() => {
      // stays pending until Ready/Resumed/Closed/Error/destroy
    });
  }

  async destroy(): Promise<void> {
    this.destroyed = true;
  }
}

describe("R3-01..R3-11 Boundary, Fault-Injection, Concurrency & Runtime-Path Regressions", () => {
  const tempDirs: string[] = [];
  const openStores: StateStore[] = [];
  const clientsToDispose: DiscordMultiBotClient[] = [];
  const stopCallbacks: Array<() => Promise<void>> = [];
  const unhandledRejections: unknown[] = [];

  const onUnhandledRejection = (reason: unknown): void => {
    unhandledRejections.push(reason);
  };

  beforeEach(() => {
    unhandledRejections.length = 0;
    process.on("unhandledRejection", onUnhandledRejection);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    while (stopCallbacks.length > 0) {
      try {
        await stopCallbacks.pop()!();
      } catch {
        // best-effort cleanup
      }
    }
    while (clientsToDispose.length > 0) {
      clientsToDispose.pop()?.dispose();
    }
    while (openStores.length > 0) {
      try {
        openStores.pop()?.close();
      } catch {
        // already closed in restart tests
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      rmSync(dir, { recursive: true, force: true });
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off("unhandledRejection", onUnhandledRejection);
    expect(unhandledRejections).toEqual([]);
  });

  function makeTempDbPath(prefix = "pdt-r3-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return join(dir, "state.sqlite");
  }

  function makeHarness(options?: {
    dbPath?: string;
    config?: AdapterConfig;
    envOverrides?: Record<string, string | undefined>;
    initialIso?: string;
    approvalTtlSeconds?: number;
    maxDiscussRounds?: number;
  }) {
    const clock = createVirtualClock(options?.initialIso ?? "2026-12-25T10:00:00.000Z");
    const dbPath = options?.dbPath ?? ":memory:";
    const config =
      options?.config ??
      createTestConfig({
        stateDbPath: dbPath,
        approvalTtlSeconds: options?.approvalTtlSeconds ?? 900,
        maxDiscussRounds: options?.maxDiscussRounds ?? 2
      });
    const env = createTestEnv({
      PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.humanOwnerPersonalToken,
      ...(options?.envOverrides ?? {})
    });
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(dbPath);
    openStores.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env,
      now: clock.now
    });
    return { clock, config, env, fakePaperclip, discord, store, coordinator };
  }

  async function createTask(
    coordinator: TeamCoordinator,
    options: {
      interactionId: string;
      interactionToken?: string;
      mode?: "develop" | "discuss" | "review";
      request?: string;
    }
  ): Promise<{ issueId: string; threadId: string }> {
    const res = await coordinator.handleInteraction({
      kind: "command",
      interactionId: options.interactionId,
      interactionToken: options.interactionToken ?? `tok-${options.interactionId}`,
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: {
        project: "demo",
        mode: options.mode ?? "develop",
        request: options.request ?? "R3 regression task"
      }
    });
    expect(res.ok).toBe(true);
    return { issueId: res.issueId!, threadId: res.threadId! };
  }

  async function setupApprovedCard(h: ReturnType<typeof makeHarness>, headSha = "aaaa111") {
    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: `ix-task-${headSha}`,
      mode: "develop"
    });
    h.fakePaperclip.submitDeveloperForReview(
      issueId,
      developer.agentId,
      `[share] Ready for review base_sha=1111111 head_sha=${headSha}`
    );
    h.fakePaperclip.submitReviewerDecision(
      issueId,
      actor.agentId,
      "approve",
      `[share] approved ${headSha}`
    );
    await h.coordinator.syncAllThreads();
    await h.coordinator.drainOutbox();
    const approveCard = h.store
      .listOpenApprovalChallengesForIssue(issueId)
      .find((c) => c.action === "approve")!;
    expect(approveCard).toBeTruthy();
    expect(approveCard.candidateSha).toBe(headSha);
    return { issueId, threadId, approveCard };
  }

  function seedHumanThreadMessage(
    discord: FakeDiscordPlatform,
    clock: ReturnType<typeof createVirtualClock>,
    threadId: string,
    content: string,
    options?: { id?: string; mentionBot?: typeof actor }
  ): DiscordMessage {
    return discord.seedMessageInChannel({
      id: options?.id ?? discord.nextSnowflake(),
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: options?.mentionBot ? `<@${options.mentionBot.userId}> ${content}` : content,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: options?.mentionBot
        ? [{ id: options.mentionBot.userId, username: "Codex", bot: true }]
        : [],
      timestamp: clock.nowIso()
    });
  }

  // ============================================================================
  // R3-01 & R3-02: Approval Click Live Verification & Retraction
  // ============================================================================

  it("R3-01: click-time listComments failure refuses approval (live_evidence_unavailable) with 0 decisions and preserves challenge until live swap rejects it", async () => {
    const h = makeHarness();
    const { issueId, threadId, approveCard } = await setupApprovedCard(h, "aaaa111");

    vi.spyOn(h.fakePaperclip, "listComments").mockRejectedValueOnce(
      new Error("Paperclip comment store temporarily unavailable")
    );

    const errRes = await h.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-click-err",
      interactionToken: "tok-click-err",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: approveCard.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${approveCard.nonce}`
    });

    expect(errRes.ok).toBe(false);
    expect(errRes.reason).toBe("live_evidence_unavailable");
    expect(h.fakePaperclip.humanDecisions).toHaveLength(0);
    expect((await h.fakePaperclip.getIssue(issueId)).status).not.toBe("done");
    // Challenge stays open because failure was transient evidence unavailability
    expect(h.store.getApprovalChallenge(approveCard.nonce)?.consumedAt).toBeNull();

    // Now developer pushes a newer unreviewed handoff right before the retry click (NO sync in between)
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Updated commit base_sha=1111111 head_sha=bbbb222"
    });

    const swapRes = await h.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-click-swap",
      interactionToken: "tok-click-swap",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: approveCard.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${approveCard.nonce}`
    });

    expect(swapRes.ok).toBe(false);
    expect(swapRes.reason).toBe("sha_mismatch");
    expect(h.fakePaperclip.humanDecisions).toHaveLength(0);
    expect((await h.fakePaperclip.getIssue(issueId)).status).not.toBe("done");
    const updatedBinding = h.store.getThreadBindingByThreadId(threadId)!;
    expect(updatedBinding.candidateHeadSha).toBe("bbbb222");
    expect(updatedBinding.reviewedHeadSha).toBeNull();
    expect(h.store.listOpenApprovalChallengesForIssue(issueId)).toHaveLength(0);
  });

  it("R3-01: concurrent Promise.allSettled approval clicks execute at most 1 human decision and reject duplicates atomically", async () => {
    const h = makeHarness();
    const { issueId, threadId, approveCard } = await setupApprovedCard(h, "dddd444");

    const results = await Promise.allSettled([
      h.coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-race-1",
        interactionToken: "tok-race-1",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: approveCard.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${approveCard.nonce}`
      }),
      h.coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-race-2",
        interactionToken: "tok-race-2",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: approveCard.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${approveCard.nonce}`
      }),
      h.coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-race-3",
        interactionToken: "tok-race-3",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: approveCard.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${approveCard.nonce}`
      })
    ]);

    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    const fulfilled = results.map(
      (r) => (r as PromiseFulfilledResult<{ ok: boolean; reason?: string }>).value
    );
    expect(fulfilled.filter((r) => r.ok)).toHaveLength(1);
    expect(fulfilled.filter((r) => !r.ok)).toHaveLength(2);
    expect(h.fakePaperclip.humanDecisions).toHaveLength(1);
    expect((await h.fakePaperclip.getIssue(issueId)).status).toBe("done");
  });

  it("R3-02: click-time handoff retraction WITHOUT prior sync refuses approval, clears reviewedHeadSha, and invalidates open challenges", async () => {
    const h = makeHarness();
    const { issueId, threadId, approveCard } = await setupApprovedCard(h, "aaaa111");

    const bindingBefore = h.store.getThreadBindingByThreadId(threadId)!;
    expect(bindingBefore.handoffCommentId).toBeTruthy();
    expect(bindingBefore.reviewedHeadSha).toBe("aaaa111");

    // Retract handoff directly on Paperclip WITHOUT running syncAllThreads()
    h.fakePaperclip.deleteServerComment(issueId, bindingBefore.handoffCommentId!);

    const res = await h.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-retract-nosync",
      interactionToken: "tok-retract-nosync",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: approveCard.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${approveCard.nonce}`
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe("handoff_retracted");
    expect(h.fakePaperclip.humanDecisions).toHaveLength(0);
    expect((await h.fakePaperclip.getIssue(issueId)).status).not.toBe("done");

    const bindingAfter = h.store.getThreadBindingByThreadId(threadId)!;
    expect(bindingAfter.reviewedHeadSha).toBeNull();
    expect(bindingAfter.candidateHeadSha).toBeNull();
    expect(bindingAfter.handoffCommentId).toBeNull();
    expect(h.store.listOpenApprovalChallengesForIssue(issueId)).toHaveLength(0);
    expect(h.store.getApprovalChallenge(approveCard.nonce)?.consumedOutcome).toBe(
      "invalidated:handoff_retracted"
    );
  });

  it("R3-02: reviewer retracting approval comment clears reviewedHeadSha, invalidates open challenges (review_approval_retracted), and blocks click", async () => {
    // Part A: Retracted reviewer approval caught on sync -> clears reviewedHeadSha, invalidates challenges, blocks click
    const h1 = makeHarness();
    const { issueId: issueId1, threadId: threadId1, approveCard: card1 } = await setupApprovedCard(
      h1,
      "aaaa111"
    );

    const reviewerComment1 = (await h1.fakePaperclip.listComments(issueId1)).find(
      (c) => c.authorAgentId === actor.agentId && c.body.includes("approved aaaa111")
    )!;
    expect(reviewerComment1).toBeTruthy();
    h1.fakePaperclip.deleteServerComment(issueId1, reviewerComment1.id);

    await h1.coordinator.syncAllThreads();
    await h1.coordinator.drainOutbox();

    expect(h1.store.getThreadBindingByThreadId(threadId1)?.reviewedHeadSha).toBeNull();
    expect(h1.store.listOpenApprovalChallengesForIssue(issueId1)).toHaveLength(0);
    expect(h1.store.getApprovalChallenge(card1.nonce)?.consumedOutcome).toBe(
      "invalidated:review_approval_retracted"
    );
    expect(
      h1.store
        .listAuditLogs({ issueId: issueId1, limit: 50 })
        .some((a) => a.action === "review_approval_retracted_invalidated")
    ).toBe(true);

    const clickAfterSync = await h1.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-rev-retract-sync",
      interactionToken: "tok-rev-retract-sync",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId1,
      messageId: card1.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${card1.nonce}`
    });
    expect(clickAfterSync.ok).toBe(false);
    expect(clickAfterSync.reason).toBe("reviewed_sha_mismatch");
    expect(h1.fakePaperclip.humanDecisions).toHaveLength(0);
    expect((await h1.fakePaperclip.getIssue(issueId1)).status).not.toBe("done");

    // Part B: Retracted reviewer approval clicked IMMEDIATELY without prior sync -> also blocked live
    const h2 = makeHarness();
    const { issueId: issueId2, threadId: threadId2, approveCard: card2 } = await setupApprovedCard(
      h2,
      "cccc333"
    );
    const reviewerComment2 = (await h2.fakePaperclip.listComments(issueId2)).find(
      (c) => c.authorAgentId === actor.agentId && c.body.includes("approved cccc333")
    )!;
    h2.fakePaperclip.deleteServerComment(issueId2, reviewerComment2.id);

    const clickWithoutSync = await h2.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-rev-retract-nosync",
      interactionToken: "tok-rev-retract-nosync",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId2,
      messageId: card2.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${card2.nonce}`
    });
    expect(clickWithoutSync.ok).toBe(false);
    expect(clickWithoutSync.reason).toBe("reviewed_sha_mismatch");
    expect(h2.fakePaperclip.humanDecisions).toHaveLength(0);
    expect((await h2.fakePaperclip.getIssue(issueId2)).status).not.toBe("done");
    expect(h2.store.getThreadBindingByThreadId(threadId2)?.reviewedHeadSha).toBeNull();
    expect(h2.store.listOpenApprovalChallengesForIssue(issueId2)).toHaveLength(0);
    expect(h2.store.getApprovalChallenge(card2.nonce)?.consumedOutcome).toBe(
      "invalidated:review_approval_retracted"
    );
    expect(
      h2.store
        .listAuditLogs({ issueId: issueId2, limit: 50 })
        .some((a) => a.action === "review_approval_retracted_invalidated")
    ).toBe(true);

    // Part C: Click-time missing completedStageIds invalidates open challenges & clears reviewedHeadSha;
    // and /task head_sha with binding.handoffCommentId === null still approves cleanly when formally reviewed!
    const h3 = makeHarness();
    const { issueId: issueId3, threadId: threadId3, approveCard: card3 } = await setupApprovedCard(
      h3,
      "eeee555"
    );
    const liveIssue3 = h3.fakePaperclip.issues.get(issueId3)!;
    liveIssue3.executionState = {
      ...liveIssue3.executionState!,
      completedStageIds: []
    };
    const clickMissingStage = await h3.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-click-missing-stage",
      interactionToken: "tok-click-missing-stage",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId3,
      messageId: card3.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${card3.nonce}`
    });
    expect(clickMissingStage.ok).toBe(false);
    expect(clickMissingStage.reason).toBe("reviewed_sha_mismatch");
    expect(h3.store.getThreadBindingByThreadId(threadId3)?.reviewedHeadSha).toBeNull();
    expect(h3.store.listOpenApprovalChallengesForIssue(issueId3)).toHaveLength(0);
    expect(h3.store.getApprovalChallenge(card3.nonce)?.consumedOutcome).toBe(
      "invalidated:review_approval_retracted"
    );

    // /task head_sha (handoffCommentId === null) + formal reviewer approval succeeds on click
    const h4 = makeHarness();
    const task4 = await h4.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-task-headsha-null-handoff",
      interactionToken: "tok-task-headsha-null-handoff",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: {
        project: "demo",
        mode: "develop",
        request: "Task with initial head_sha",
        base_sha: "1111111",
        head_sha: "ffff666"
      }
    });
    expect(task4.ok).toBe(true);
    expect(h4.store.getThreadBindingByThreadId(task4.threadId!)?.handoffCommentId).toBeNull();
    h4.fakePaperclip.submitDeveloperForReview(
      task4.issueId!,
      developer.agentId,
      "[share] Ready for review (no inline SHA, bound from /task)"
    );
    h4.fakePaperclip.submitReviewerDecision(
      task4.issueId!,
      actor.agentId,
      "approve",
      "[share] approved ffff666"
    );
    await h4.coordinator.syncAllThreads();
    await h4.coordinator.drainOutbox();
    const card4 = h4.store
      .listOpenApprovalChallengesForIssue(task4.issueId!)
      .find((c) => c.action === "approve")!;
    expect(card4).toBeTruthy();
    const clickTaskHeadSha = await h4.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-click-task-headsha",
      interactionToken: "tok-click-task-headsha",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: task4.threadId!,
      messageId: card4.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${card4.nonce}`
    });
    expect(clickTaskHeadSha.ok).toBe(true);
    expect(h4.fakePaperclip.humanDecisions).toHaveLength(1);
    expect((await h4.fakePaperclip.getIssue(task4.issueId!)).status).toBe("done");
  });

  // ============================================================================
  // R3-03: Formal Review Evidence Boundaries
  // ============================================================================

  it("R3-03: executionState.lastDecisionOutcome === 'changes_requested' and missing completedStageIds block reviewedHeadSha binding", async () => {
    // Case A: lastDecisionOutcome === "changes_requested"
    const hA = makeHarness();
    const taskA = await createTask(hA.coordinator, { interactionId: "ix-r3-03-a", mode: "develop" });
    hA.fakePaperclip.submitDeveloperForReview(
      taskA.issueId,
      developer.agentId,
      "[share] base_sha=1111111 head_sha=aaaa111"
    );
    hA.fakePaperclip.submitReviewerDecision(
      taskA.issueId,
      actor.agentId,
      "approve",
      "[share] approved aaaa111"
    );
    const issueA = hA.fakePaperclip.issues.get(taskA.issueId)!;
    issueA.executionState = {
      ...issueA.executionState!,
      lastDecisionOutcome: "changes_requested"
    };

    await hA.coordinator.syncAllThreads();
    await hA.coordinator.drainOutbox();

    expect(hA.store.getThreadBindingByThreadId(taskA.threadId)?.reviewedHeadSha).toBeNull();
    expect(hA.store.listOpenApprovalChallengesForIssue(taskA.issueId)).toHaveLength(0);

    // Case B: completedStageIds present but missing preceding review stage ID
    const hB = makeHarness();
    const taskB = await createTask(hB.coordinator, { interactionId: "ix-r3-03-b", mode: "develop" });
    hB.fakePaperclip.submitDeveloperForReview(
      taskB.issueId,
      developer.agentId,
      "[share] base_sha=1111111 head_sha=aaaa111"
    );
    hB.fakePaperclip.submitReviewerDecision(
      taskB.issueId,
      actor.agentId,
      "approve",
      "[share] approved aaaa111"
    );
    const issueB = hB.fakePaperclip.issues.get(taskB.issueId)!;
    const reviewStageId = issueB.executionPolicy!.stages.find((s) => s.type === "review")!.id!;
    expect(reviewStageId).toBeTruthy();

    issueB.executionState = {
      ...issueB.executionState!,
      completedStageIds: []
    };

    await hB.coordinator.syncAllThreads();
    await hB.coordinator.drainOutbox();

    expect(hB.store.getThreadBindingByThreadId(taskB.threadId)?.reviewedHeadSha).toBeNull();
    expect(hB.store.listOpenApprovalChallengesForIssue(taskB.issueId)).toHaveLength(0);

    // Once upstream completes the review stage ID, binding + approval card emission succeeds
    issueB.executionState = {
      ...issueB.executionState!,
      completedStageIds: [reviewStageId],
      lastDecisionOutcome: "approved"
    };

    await hB.coordinator.syncAllThreads();
    await hB.coordinator.drainOutbox();

    expect(hB.store.getThreadBindingByThreadId(taskB.threadId)?.reviewedHeadSha).toBe("aaaa111");
    expect(hB.store.listOpenApprovalChallengesForIssue(taskB.issueId)).toHaveLength(2);
  });

  it("R3-03: negated, deferral, and wrong-SHA reviewer comments are rejected while valid ZH/EN approvals bind reviewedHeadSha", async () => {
    const makeComment = (body: string): PaperclipComment => ({
      id: "cmt-check",
      issueId: "issue-check",
      authorType: "agent",
      authorAgentId: actor.agentId,
      body,
      createdAt: "2026-12-25T10:00:00.000Z"
    });

    // Direct helper boundary checks
    expect(isFormalReviewApprovalComment(makeComment("[share] not yet approved"), "bbbb222")).toBe(
      false
    );
    expect(isFormalReviewApprovalComment(makeComment("[share] 未审 bbbb222"), "bbbb222")).toBe(
      false
    );
    expect(
      isFormalReviewApprovalComment(makeComment("[share] approved deadbeef"), "bbbb222")
    ).toBe(false);
    expect(
      isFormalReviewApprovalComment(makeComment("[share] 暂不通过 bbbb222"), "bbbb222")
    ).toBe(false);
    expect(
      isFormalReviewApprovalComment(makeComment("[share] 审查通过 bbbb222"), "bbbb222")
    ).toBe(true);
    expect(
      isFormalReviewApprovalComment(makeComment("[share] Approved bbbb222"), "bbbb222")
    ).toBe(true);

    // End-to-end sync verification with real Paperclip workflow
    const h = makeHarness();
    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: "ix-r3-03-comments",
      mode: "develop"
    });

    h.fakePaperclip.submitDeveloperForReview(
      issueId,
      developer.agentId,
      "[share] base_sha=1111111 head_sha=bbbb222"
    );
    h.fakePaperclip.submitReviewerDecision(
      issueId,
      actor.agentId,
      "approve",
      "[share] not yet approved"
    );
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: actor.agentId,
      body: "[share] 未审"
    });
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: actor.agentId,
      body: "[share] approved deadbeef"
    });

    await h.coordinator.syncAllThreads();
    await h.coordinator.drainOutbox();

    expect(h.store.getThreadBindingByThreadId(threadId)?.candidateHeadSha).toBe("bbbb222");
    expect(h.store.getThreadBindingByThreadId(threadId)?.reviewedHeadSha).toBeNull();
    expect(h.store.listOpenApprovalChallengesForIssue(issueId)).toHaveLength(0);

    // Valid ZH approval comment binds reviewedHeadSha and emits approval card
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: actor.agentId,
      body: "[share] 审查通过 bbbb222"
    });

    await h.coordinator.syncAllThreads();
    await h.coordinator.drainOutbox();

    expect(h.store.getThreadBindingByThreadId(threadId)?.reviewedHeadSha).toBe("bbbb222");
    const openCards = h.store.listOpenApprovalChallengesForIssue(issueId);
    expect(openCards).toHaveLength(2);
    expect(openCards.every((c) => c.candidateSha === "bbbb222")).toBe(true);
  });

  // ============================================================================
  // R3-04: Unified Project Scope Guard Across Live, Recovery & Backfill
  // ============================================================================

  it("R3-04: issue moved to unauthorized projectId or companyId blocks writes across live handleThreadMessage, recoverIncompleteInboundEvents, and backfillInboundThreads", async () => {
    for (const moveTarget of ["projectId", "companyId"] as const) {
      const h = makeHarness();
      const { issueId, threadId } = await createTask(h.coordinator, {
        interactionId: `ix-r3-04-move-${moveTarget}`,
        mode: "develop"
      });

      // Seed a failed inbound event BEFORE moving the issue so recovery must re-check live scope
      const recoveryMsg = seedHumanThreadMessage(
        h.discord,
        h.clock,
        threadId,
        `pre-move-failed-${moveTarget}`
      );
      vi.spyOn(h.fakePaperclip, "postComment").mockRejectedValueOnce(
        new Error("transient write failure before move")
      );
      await h.coordinator
        .handleInboundMessage({
          receivedByBot: "paperclip",
          receiverHasMessageContentIntent: true,
          message: recoveryMsg
        })
        .catch(() => undefined);

      // Move the issue out of authorized project/company scope
      const liveIssue = h.fakePaperclip.issues.get(issueId)!;
      if (moveTarget === "projectId") {
        liveIssue.projectId = "00000000-0000-4000-8000-000000000999";
      } else {
        liveIssue.companyId = "00000000-0000-4000-8000-000000000888";
      }

      const wakeupsBefore = h.fakePaperclip.wakeupCalls.length;

      // 1. Live handleThreadMessage blocked
      const liveMsg = seedHumanThreadMessage(h.discord, h.clock, threadId, `live-after-${moveTarget}`);
      const liveRes = await h.coordinator.handleInboundMessage({
        receivedByBot: "paperclip",
        receiverHasMessageContentIntent: true,
        message: liveMsg
      });
      expect(liveRes.action).toBe("ignored");
      expect(liveRes.reason).toBe("target_issue_scope_mismatch");

      // 2. recoverIncompleteInboundEvents blocked & marks pre-move failed event ignored
      const recovered = await h.coordinator.recoverIncompleteInboundEvents();
      expect(recovered).toBe(0);
      expect(
        h.store.getInboundEvent(`${TEST_IDS.guildId}:${threadId}:${recoveryMsg.id}`)?.status
      ).toBe("ignored");

      // 3. backfillInboundThreads blocked for unseen Discord-only message
      seedHumanThreadMessage(h.discord, h.clock, threadId, `backfill-after-${moveTarget}`);
      const backfilled = await h.coordinator.backfillInboundThreads();
      expect(backfilled).toBe(0);

      // 4. /note slash command also blocked on moved projectId / companyId (0 writes)
      const noteRes = await h.coordinator.handleInteraction({
        kind: "command",
        interactionId: `ix-r3-04-note-${moveTarget}`,
        interactionToken: `tok-r3-04-note-${moveTarget}`,
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "note",
        options: { content: `note-after-${moveTarget}` }
      });
      expect(noteRes.ok).toBe(false);
      expect(noteRes.reason).toBe("target_issue_scope_mismatch");

      // Zero human comments written, zero wakeups dispatched, scope violation audited across all 4 entry points
      const humanComments = (await h.fakePaperclip.listComments(issueId)).filter(
        (c) => c.kvLabels?.pdt_source === "discord_human"
      );
      expect(humanComments).toHaveLength(0);
      expect(h.fakePaperclip.wakeupCalls.length).toBe(wakeupsBefore);
      const scopeViolations = h.store
        .listAuditLogs({ issueId, limit: 50 })
        .filter((a) => a.action === "inbound_scope_violation");
      expect(scopeViolations.length).toBeGreaterThanOrEqual(4);
      expect(
        scopeViolations.some((a) => {
          const detail = JSON.parse(a.detailJson) as Record<string, unknown>;
          return detail.phase === "slash_note";
        })
      ).toBe(true);
    }
  });

  it("R3-04: transient getIssue failure keeps event recoverable ('failed'), blocks writes & REST cursor advance, and recovers cleanly with 1 comment once getIssue recovers", async () => {
    const h = makeHarness();
    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: "ix-r3-04-transient",
      mode: "develop"
    });

    const msg = seedHumanThreadMessage(h.discord, h.clock, threadId, "authorized-recover-once");
    const eventKey = `${TEST_IDS.guildId}:${threadId}:${msg.id}`;

    const getIssueSpy = vi
      .spyOn(h.fakePaperclip, "getIssue")
      .mockRejectedValue(new Error("503 Paperclip read outage"));

    // Live attempt fails closed and preserves "failed" status
    await expect(
      h.coordinator.handleInboundMessage({
        receivedByBot: "paperclip",
        receiverHasMessageContentIntent: true,
        message: msg
      })
    ).rejects.toThrow();

    expect(h.store.getInboundEvent(eventKey)?.status).toBe("failed");
    expect(
      (await h.fakePaperclip.listComments(issueId)).filter(
        (c) => c.kvLabels?.pdt_source === "discord_human"
      )
    ).toHaveLength(0);

    // Backfill while getIssue is still unavailable: 0 writes, REST cursor stays null
    expect(await h.coordinator.backfillInboundThreads()).toBe(0);
    expect(h.store.getInboundEvent(eventKey)?.status).toBe("failed");
    expect(h.store.getThreadBindingByThreadId(threadId)?.lastRestScannedDiscordMessageId).toBeNull();

    // /note while getIssue is unavailable also fails closed (0 writes, audited, no raw diagnostic leak)
    const noteOutageRes = await h.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-04-note-outage",
      interactionToken: "tok-r3-04-note-outage",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "note",
      options: { content: "note-during-getIssue-outage" }
    });
    expect(noteOutageRes.ok).toBe(false);
    const noteOutageEdit = h.discord.interactionEdits.find(
      (e) => e.interactionId === "ix-r3-04-note-outage"
    );
    expect(noteOutageEdit?.content).toMatch(/err-[0-9a-f]{8}/);
    expect(noteOutageEdit?.content).not.toContain("503 Paperclip read outage");
    expect(
      h.store.listAuditLogs({ issueId, limit: 50 }).some((a) => {
        if (a.action !== "inbound_scope_check_unavailable") return false;
        const detail = JSON.parse(a.detailJson) as Record<string, unknown>;
        return detail.phase === "slash_note";
      })
    ).toBe(true);
    expect(
      (await h.fakePaperclip.listComments(issueId)).filter(
        (c) => c.kvLabels?.pdt_source === "discord_human"
      )
    ).toHaveLength(0);

    // Restore getIssue -> recovery + backfill succeed cleanly with strictly 1 comment!
    getIssueSpy.mockRestore();

    expect(await h.coordinator.recoverIncompleteInboundEvents()).toBe(1);
    expect(await h.coordinator.backfillInboundThreads()).toBe(0);

    const humanComments = (await h.fakePaperclip.listComments(issueId)).filter(
      (c) => c.kvLabels?.pdt_source === "discord_human"
    );
    expect(humanComments).toHaveLength(1);
    expect(humanComments[0]!.body).toContain("authorized-recover-once");
    expect(h.store.getInboundEvent(eventKey)?.status).toBe("completed");
    expect(h.store.getThreadBindingByThreadId(threadId)?.lastRestScannedDiscordMessageId).toBe(
      msg.id
    );
  });

  // ============================================================================
  // R3-05: Separated REST Cursor vs Live Gateway Progress on Real Temp SQLite
  // ============================================================================

  it("R3-05: real temp SQLite close/reopen recovers Discord-only M1 & M3 while deduplicating Gateway M2 & M4, and subsequent backfill starts from M4", async () => {
    const dbPath = makeTempDbPath("pdt-r3-05-sqlite-");
    const h1 = makeHarness({ dbPath });
    const { issueId, threadId } = await createTask(h1.coordinator, {
      interactionId: "ix-r3-05-gaps",
      mode: "develop"
    });

    // Seed M1, M2, M3, M4 in ascending snowflake order
    const m1 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "R3-05-M1-discord-only");
    const m2 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "R3-05-M2-live-gateway");
    const m3 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "R3-05-M3-discord-only");
    const m4 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "R3-05-M4-live-gateway");

    // Live Gateway processes ONLY M2 and M4
    await h1.coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: m2
    });
    await h1.coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: m4
    });

    const bindingBeforeClose = h1.store.getThreadBindingByThreadId(threadId)!;
    expect(bindingBeforeClose.lastInboundDiscordMessageId).toBe(m4.id);
    expect(bindingBeforeClose.lastRestScannedDiscordMessageId).toBeNull();

    // Real SQLite close & reopen
    h1.store.close();
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config: h1.config,
      paperclip: h1.fakePaperclip,
      discord: h1.discord,
      store: store2,
      env: h1.env,
      now: h1.clock.now
    });

    h1.discord.restCalls.length = 0;
    const recoveredCount = await coord2.backfillInboundThreads();
    expect(recoveredCount).toBe(2); // M1 and M3 only

    const comments = (await h1.fakePaperclip.listComments(issueId)).filter(
      (c) => c.kvLabels?.pdt_source === "discord_human"
    );
    expect(comments.filter((c) => c.body.includes("R3-05-M1-discord-only"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("R3-05-M2-live-gateway"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("R3-05-M3-discord-only"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("R3-05-M4-live-gateway"))).toHaveLength(1);
    expect(comments).toHaveLength(4);
    expect(store2.getThreadBindingByThreadId(threadId)?.lastRestScannedDiscordMessageId).toBe(m4.id);

    // Subsequent backfill starts strictly from committed REST cursor M4 (NOT "0")
    h1.discord.restCalls.length = 0;
    expect(await coord2.backfillInboundThreads()).toBe(0);
    const followUpCalls = h1.discord.restCalls.filter(
      (c) => c.operation === "listChannelMessages" && c.channelId === threadId
    );
    expect(followUpCalls).toHaveLength(1);
    expect(followUpCalls[0]!.query).toEqual({ after: m4.id, limit: 100 });
  });

  it("R3-05: transient failure on M3 during REST scan holds lastRestScannedDiscordMessageId strictly < M3 and advances to M4 only after M3 recovers", async () => {
    const dbPath = makeTempDbPath("pdt-r3-05-fail-m3-");
    const h1 = makeHarness({ dbPath });
    const { issueId, threadId } = await createTask(h1.coordinator, {
      interactionId: "ix-r3-05-m3fail",
      mode: "develop"
    });

    const m1 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "M1-ok");
    const m2 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "M2-live");
    const m3 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "M3-transient-fail");
    const m4 = seedHumanThreadMessage(h1.discord, h1.clock, threadId, "M4-live");

    await h1.coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: m2
    });
    await h1.coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: m4
    });

    const origPostComment = h1.fakePaperclip.postComment.bind(h1.fakePaperclip);
    let failedM3Once = false;
    const postSpy = vi
      .spyOn(h1.fakePaperclip, "postComment")
      .mockImplementation(async (targetIssueId, input) => {
        if (!failedM3Once && input.body.includes("M3-transient-fail")) {
          failedM3Once = true;
          throw new Error("503 transient failure while writing M3");
        }
        return origPostComment(targetIssueId, input);
      });

    // First backfill: M1 succeeds, M2 deduplicates, M3 fails -> REST cursor MUST stay strictly < M3!
    const pass1Count = await h1.coordinator.backfillInboundThreads();
    expect(failedM3Once).toBe(true);
    expect(pass1Count).toBe(1); // M1 only

    const restCursorAfterPass1 =
      h1.store.getThreadBindingByThreadId(threadId)?.lastRestScannedDiscordMessageId;
    expect(restCursorAfterPass1).toBeTruthy();
    expect(BigInt(restCursorAfterPass1!)).toBeLessThan(BigInt(m3.id));
    expect(restCursorAfterPass1).toBe(m2.id);

    // Close & reopen real temp SQLite, restore postComment, and re-run backfill
    postSpy.mockRestore();
    h1.store.close();
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config: h1.config,
      paperclip: h1.fakePaperclip,
      discord: h1.discord,
      store: store2,
      env: h1.env,
      now: h1.clock.now
    });

    const pass2Count = await coord2.backfillInboundThreads();
    expect(pass2Count).toBe(1); // M3 recovered!

    const comments = (await h1.fakePaperclip.listComments(issueId)).filter(
      (c) => c.kvLabels?.pdt_source === "discord_human"
    );
    expect(comments.filter((c) => c.body.includes("M1-ok"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("M2-live"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("M3-transient-fail"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("M4-live"))).toHaveLength(1);
    expect(comments).toHaveLength(4);
    expect(store2.getThreadBindingByThreadId(threadId)?.lastRestScannedDiscordMessageId).toBe(m4.id);
    // Sanity check M1 was never duplicated
    expect(m1.id).not.toBe(m3.id);
  });

  // ============================================================================
  // R3-06: Delegated Child Transient Lookup vs Confirmed 404
  // ============================================================================

  it("R3-06: transient getIssue failure preserves persisted delegation, creates 0 duplicate children, and on retry wakes the exact original childIssueId", async () => {
    const h = makeHarness();
    h.fakePaperclip.deferConcurrentExecutionOnSameIssue = true;

    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: "ix-r3-06-transient",
      mode: "discuss",
      request: "Discuss architecture with delegation"
    });

    const originalDelegation = h.store.getActiveDelegatedChildTask(issueId, actor.agentId);
    expect(originalDelegation).toBeTruthy();
    const originalChildId = originalDelegation!.childIssueId;

    const origGetIssue = h.fakePaperclip.getIssue.bind(h.fakePaperclip);
    let injectedTransient = false;
    const getIssueSpy = vi.spyOn(h.fakePaperclip, "getIssue").mockImplementation(async (id) => {
      if (id === originalChildId && !injectedTransient) {
        injectedTransient = true;
        throw new Error("503 temporary delegated child lookup failure");
      }
      return origGetIssue(id);
    });

    const msg = seedHumanThreadMessage(h.discord, h.clock, threadId, "Please check edge case", {
      mentionBot: actor
    });
    const eventKey = `${TEST_IDS.guildId}:${threadId}:${msg.id}`;

    const wakeupsBefore = h.fakePaperclip.wakeupCalls.length;
    await expect(
      h.coordinator.handleInboundMessage({
        receivedByBot: "paperclip",
        receiverHasMessageContentIntent: true,
        message: msg
      })
    ).rejects.toThrow();

    expect(injectedTransient).toBe(true);
    // Persisted delegation preserved & 0 duplicate children created!
    expect(h.store.getActiveDelegatedChildTask(issueId, actor.agentId)?.childIssueId).toBe(
      originalChildId
    );
    const childrenAfterFault = [...h.fakePaperclip.issues.values()].filter(
      (i) => i.parentId === issueId && i.assigneeAgentId === actor.agentId
    );
    expect(childrenAfterFault.map((c) => c.id)).toEqual([originalChildId]);
    expect(h.store.getInboundEvent(eventKey)?.status).toBe("failed");
    expect(
      h.store
        .listAuditLogs({ issueId: originalChildId, limit: 20 })
        .some((a) => a.action === "delegated_child_lookup_unavailable")
    ).toBe(true);

    // Restore getIssue and retry via recovery -> wakes exact original childIssueId!
    getIssueSpy.mockRestore();
    const recovered = await h.coordinator.recoverIncompleteInboundEvents();
    expect(recovered).toBe(1);

    const childrenAfterRetry = [...h.fakePaperclip.issues.values()].filter(
      (i) => i.parentId === issueId && i.assigneeAgentId === actor.agentId
    );
    expect(childrenAfterRetry.map((c) => c.id)).toEqual([originalChildId]);

    const newWakeups = h.fakePaperclip.wakeupCalls
      .slice(wakeupsBefore)
      .filter((w) => w.agentId === actor.agentId);
    expect(newWakeups).toHaveLength(1);
    expect(newWakeups[0]!.issueId).toBe(originalChildId);
    expect(h.store.getInboundEvent(eventKey)?.status).toBe("completed");
  });

  it("R3-06: confirmed 404 (PaperclipApiError(404)) deactivates stale delegation and cleanly creates a fresh delegated child when issue_execution_deferred triggers", async () => {
    const h = makeHarness();
    h.fakePaperclip.deferConcurrentExecutionOnSameIssue = true;

    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: "ix-r3-06-404",
      mode: "discuss",
      request: "Discuss architecture with stale child 404"
    });

    const originalDelegation = h.store.getActiveDelegatedChildTask(issueId, actor.agentId)!;
    expect(originalDelegation).toBeTruthy();
    const originalChildId = originalDelegation.childIssueId;

    // Remove stale child from Paperclip so getIssue throws PaperclipApiError(404)
    h.fakePaperclip.issues.delete(originalChildId);
    // Keep root busy so waking actor on root triggers 202 skipped: issue_execution_deferred -> fresh child delegation
    h.fakePaperclip.configureNextWakeupSkip(actor.agentId, {
      reason: "issue_execution_deferred"
    });

    const wakeupsBefore = h.fakePaperclip.wakeupCalls.length;
    const msg = seedHumanThreadMessage(h.discord, h.clock, threadId, "Follow up after 404", {
      mentionBot: actor
    });

    const res = await h.coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: msg
    });
    expect(res.action).toBe("thread_reply_recorded");

    const freshDelegation = h.store.getActiveDelegatedChildTask(issueId, actor.agentId)!;
    expect(freshDelegation).toBeTruthy();
    expect(freshDelegation.childIssueId).not.toBe(originalChildId);
    expect(h.fakePaperclip.issues.has(freshDelegation.childIssueId)).toBe(true);

    expect(
      h.store
        .listAuditLogs({ issueId: originalChildId, limit: 20 })
        .some((a) => a.action === "delegated_child_task_invalidated" && a.outcome === "child_not_found")
    ).toBe(true);

    const actorWakeups = h.fakePaperclip.wakeupCalls
      .slice(wakeupsBefore)
      .filter((w) => w.agentId === actor.agentId);
    expect(actorWakeups.some((w) => w.issueId === freshDelegation.childIssueId)).toBe(true);
  });

  // ============================================================================
  // R3-07 & R3-08: Discuss Round Eligibility, Full Pagination & Uncertainty
  // ============================================================================

  it("R3-07: unshared draft, internal:true note, and deleted [share] comment do NOT consume failed Round-2 dispatch or enter discussRespondedInRound", async () => {
    const h = makeHarness();
    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: "ix-r3-07-ineligible",
      mode: "discuss",
      request: "Round 2 eligibility boundary check"
    });

    // Both participants complete Round 1
    for (const bot of [actor, developer]) {
      h.fakePaperclip.addServerComment(issueId, {
        authorAgentId: bot.agentId,
        body: `[share] Round 1 opinion from ${bot.agentId}`
      });
    }

    vi.spyOn(h.fakePaperclip, "wakeAgent").mockRejectedValueOnce(
      new Error("temporary 503 before acceptance")
    );
    await h.coordinator.syncThread(threadId);

    const pending = h.store.listPendingDiscussRoundDispatches(threadId);
    expect(pending).toHaveLength(1);
    const targetAgentId = pending[0]!.participantAgentId;

    // 1. Unshared draft
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: targetAgentId,
      body: "Private unshared draft note"
    });
    // 2. internal: true note (even with [share] prefix!)
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: targetAgentId,
      body: "[share] Internal scratchpad note",
      internal: true
    });
    // 3. Deleted [share] comment
    const deletedShare = h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: targetAgentId,
      body: "[share] Retracted round 2 comment"
    });
    h.fakePaperclip.deleteServerComment(issueId, deletedShare.id);

    const wakeupsBefore = h.fakePaperclip.wakeupCalls.length;
    await h.coordinator.syncThread(threadId);
    await h.coordinator.syncThread(threadId);

    expect(
      h.store.getThreadBindingByThreadId(threadId)?.discussRespondedInRound
    ).not.toContain(targetAgentId);
    const retriedWakeups = h.fakePaperclip.wakeupCalls
      .slice(wakeupsBefore)
      .map((w) => w.agentId);
    expect(retriedWakeups).toEqual([targetAgentId]);
  });

  it("R3-08: valid shared Round-2 reply at comment #125 (page 3) suppresses duplicate wakeup and populates discussRespondedInRound", async () => {
    const h = makeHarness();
    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: "ix-r3-08-page3",
      mode: "discuss",
      request: "Deep pagination discuss reconciliation"
    });

    for (const bot of [actor, developer]) {
      h.fakePaperclip.addServerComment(issueId, {
        authorAgentId: bot.agentId,
        body: `[share] Round 1 from ${bot.agentId}`
      });
    }

    vi.spyOn(h.fakePaperclip, "wakeAgent").mockRejectedValueOnce(
      new Error("timeout after acceptance")
    );
    await h.coordinator.syncThread(threadId);

    const pending = h.store.listPendingDiscussRoundDispatches(threadId);
    expect(pending).toHaveLength(1);
    const targetAgentId = pending[0]!.participantAgentId;

    // Seed 124 internal comments so the valid shared reply sits at comment #125 (page 3 at pageSize=50)
    for (let i = 1; i <= 124; i += 1) {
      h.fakePaperclip.addServerComment(issueId, {
        body: `Internal telemetry entry #${i}`,
        internal: true
      });
    }
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: targetAgentId,
      body: "[share] Genuine Round 2 response at comment #125"
    });

    const wakeupsBefore = h.fakePaperclip.wakeupCalls.length;
    await h.coordinator.syncThread(threadId);

    expect(h.fakePaperclip.wakeupCalls.slice(wakeupsBefore)).toEqual([]);
    expect(h.store.getThreadBindingByThreadId(threadId)?.discussRespondedInRound).toContain(
      targetAgentId
    );
    expect(h.store.listPendingDiscussRoundDispatches(threadId)).toHaveLength(0);
  });

  it("R3-07/R3-08: transient listComments failure during reconciliation keeps dispatch pending without blind double-wakeup", async () => {
    const h = makeHarness();
    const { issueId, threadId } = await createTask(h.coordinator, {
      interactionId: "ix-r3-08-uncertain",
      mode: "discuss",
      request: "Uncertain reconciliation keep pending"
    });

    for (const bot of [actor, developer]) {
      h.fakePaperclip.addServerComment(issueId, {
        authorAgentId: bot.agentId,
        body: `[share] Round 1 from ${bot.agentId}`
      });
    }

    vi.spyOn(h.fakePaperclip, "wakeAgent").mockRejectedValueOnce(
      new Error("timeout after acceptance")
    );
    await h.coordinator.syncThread(threadId);

    const pendingBefore = h.store.listPendingDiscussRoundDispatches(threadId);
    expect(pendingBefore).toHaveLength(1);
    const targetAgentId = pendingBefore[0]!.participantAgentId;

    // Fail listComments during reconciliation drain -> must stay pending with ZERO blind wakeups!
    const listSpy = vi
      .spyOn(h.fakePaperclip, "listComments")
      .mockRejectedValue(new Error("503 listComments outage during reconciliation"));

    const wakeupsBefore = h.fakePaperclip.wakeupCalls.length;
    const drainSummary = await h.coordinator.drainPendingDiscussDispatches(threadId);

    expect(drainSummary.failed).toBe(1);
    expect(h.fakePaperclip.wakeupCalls.slice(wakeupsBefore)).toEqual([]);
    expect(h.store.listPendingDiscussRoundDispatches(threadId)).toHaveLength(1);
    expect(
      h.store
        .listAuditLogs({ issueId, limit: 20 })
        .some(
          (a) =>
            a.action === "discuss_round_dispatch_reconcile_uncertain" &&
            a.outcome === "uncertain_keep_pending"
        )
    ).toBe(true);

    // Once listComments recovers and participant's reply is visible, reconciliation completes cleanly with 0 wakeups
    listSpy.mockRestore();
    h.fakePaperclip.addServerComment(issueId, {
      authorAgentId: targetAgentId,
      body: "[share] Round 2 delivered before timeout"
    });
    await h.coordinator.syncThread(threadId);

    expect(h.fakePaperclip.wakeupCalls.slice(wakeupsBefore)).toEqual([]);
    expect(h.store.listPendingDiscussRoundDispatches(threadId)).toHaveLength(0);
    expect(h.store.getThreadBindingByThreadId(threadId)?.discussRespondedInRound).toContain(
      targetAgentId
    );
  });

  // ============================================================================
  // R3-09: Gateway RESUMED, Timeout, Fatal Close, Interaction 401 & Poll-Tick Recovery
  // ============================================================================

  it("R3-09: WebSocketShardEvents.Resumed completes management recovery once and gatewayReadyTimeoutMs fails cleanly without false recovery", async () => {
    // Part A: WebSocketShardEvents.Resumed completes management recovery strictly once
    const configA = createTestConfig();
    const envA = createTestEnv();
    const discordA = new FakeDiscordPlatform({ config: configA });
    const storeA = new StateStore(":memory:");
    openStores.push(storeA);
    const coordinatorA = new TeamCoordinator({
      config: configA,
      discord: discordA,
      store: storeA,
      env: envA,
      paperclip: new FakePaperclipServer()
    });
    const managersA: PendingGatewayManager[] = [];
    const logsA: string[] = [];

    const runningA = await runCliStart({
      config: configA,
      env: envA,
      discord: discordA,
      store: storeA,
      coordinator: coordinatorA,
      disablePollTimer: true,
      logger: { log: (m) => logsA.push(String(m)), error: () => {} },
      createGatewaySession: (opts) =>
        new DiscordGatewaySession({
          ...opts,
          createWebSocketManager: () => {
            const mgr = new PendingGatewayManager();
            if (opts.role === "paperclip") managersA.push(mgr);
            return mgr;
          }
        })
    });
    stopCallbacks.push(() => runningA.stop());

    managersA[0]!.emit(WebSocketShardEvents.Ready);
    await runningA.supervisor.flushPendingCallbacks();
    managersA[0]!.emit(WebSocketShardEvents.Closed, 4014);
    await runningA.supervisor.flushPendingCallbacks();
    expect(runningA.supervisor.getManagementHealth().authFailed).toBe(true);

    logsA.length = 0;
    let reconnectCallsA = 0;
    const origReconnectA = coordinatorA.handleBotReconnect.bind(coordinatorA);
    coordinatorA.handleBotReconnect = async (role) => {
      if (role === "paperclip") reconnectCallsA += 1;
      return origReconnectA(role);
    };

    const recoveryPromiseA = runningA.supervisor.recoverManagementBot();
    await new Promise<void>((r) => setImmediate(r));
    expect(managersA).toHaveLength(2);
    expect(runningA.supervisor.getManagementHealth().status).not.toBe("online");
    expect(reconnectCallsA).toBe(0);

    managersA[1]!.emit(WebSocketShardEvents.Resumed);
    await runningA.supervisor.flushPendingCallbacks();
    const outcomeA = await recoveryPromiseA;

    expect(outcomeA).toEqual({ recovered: true, state: "online" });
    expect(runningA.supervisor.getManagementHealth().status).toBe("online");
    expect(reconnectCallsA).toBe(1);
    expect(logsA.filter((l) => l.includes("management_bot_recovered"))).toHaveLength(1);

    // Part B: gatewayReadyTimeoutMs fails recovery cleanly (non-fatal backoff, 0 false recovery)
    const configB = createTestConfig();
    const envB = createTestEnv();
    const discordB = new FakeDiscordPlatform({ config: configB });
    const storeB = new StateStore(":memory:");
    openStores.push(storeB);
    const coordinatorB = new TeamCoordinator({
      config: configB,
      discord: discordB,
      store: storeB,
      env: envB,
      paperclip: new FakePaperclipServer()
    });
    const managersB: PendingGatewayManager[] = [];
    const logsB: string[] = [];

    const runningB = await runCliStart({
      config: configB,
      env: envB,
      discord: discordB,
      store: storeB,
      coordinator: coordinatorB,
      disablePollTimer: true,
      gatewayReadyTimeoutMs: 50,
      logger: { log: (m) => logsB.push(String(m)), error: () => {} },
      createGatewaySession: (opts) =>
        new DiscordGatewaySession({
          ...opts,
          createWebSocketManager: () => {
            const mgr = new PendingGatewayManager();
            if (opts.role === "paperclip") managersB.push(mgr);
            return mgr;
          }
        })
    });
    stopCallbacks.push(() => runningB.stop());

    managersB[0]!.emit(WebSocketShardEvents.Ready);
    await runningB.supervisor.flushPendingCallbacks();
    managersB[0]!.emit(WebSocketShardEvents.Closed, 4014);
    await runningB.supervisor.flushPendingCallbacks();

    logsB.length = 0;
    let reconnectCallsB = 0;
    const origReconnectB = coordinatorB.handleBotReconnect.bind(coordinatorB);
    coordinatorB.handleBotReconnect = async (role) => {
      if (role === "paperclip") reconnectCallsB += 1;
      return origReconnectB(role);
    };

    const outcomeB = await runningB.supervisor.recoverManagementBot();
    await runningB.supervisor.flushPendingCallbacks();

    expect(outcomeB.recovered).toBe(false);
    expect(runningB.supervisor.getManagementHealth().status).not.toBe("online");
    expect(runningB.supervisor.getManagementHealth().authFailed).toBe(false);
    expect(runningB.supervisor.getManagementHealth().reconnectSuppressed).toBe(false);
    expect(reconnectCallsB).toBe(0);
    expect(logsB.some((l) => l.includes("management_bot_recovered"))).toBe(false);

    // Part C: Fatal Gateway close (4004) during recovery permanently suppresses auto-reconnect
    const attemptFatal = runningB.supervisor.recoverManagementBot();
    await new Promise<void>((r) => setImmediate(r));
    const latestMgr = managersB.at(-1)!;
    latestMgr.emit(WebSocketShardEvents.Closed, 4004);
    await runningB.supervisor.flushPendingCallbacks();
    const outcomeFatal = await attemptFatal;
    expect(outcomeFatal.recovered).toBe(false);
    expect(runningB.supervisor.getManagementHealth().status).toBe("attention");
    expect(runningB.supervisor.getManagementHealth().authFailed).toBe(true);
    expect(runningB.supervisor.getManagementHealth().reconnectSuppressed).toBe(true);
    expect(reconnectCallsB).toBe(0);
  });

  it("R3-09: expired interaction callback 401 on DiscordMultiBotClient.respondToInteraction does NOT trip Paperclip management bot authFailed", async () => {
    const config = createTestConfig();
    const tokens = createTestBotTokens();
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/users/@me")) {
        return new Response(
          JSON.stringify({
            id: TEST_IDS.bots.paperclip.userId,
            username: "Paperclip",
            bot: true
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/oauth2/applications/@me")) {
        return new Response(
          JSON.stringify({
            id: TEST_IDS.bots.paperclip.appId,
            name: "Paperclip App"
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/interactions/") && url.endsWith("/callback") && init?.method === "POST") {
        return new Response(
          JSON.stringify({ code: 10062, message: "Unknown interaction" }),
          { status: 401, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(JSON.stringify({ message: "401: Unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" }
      });
    });

    const client = new DiscordMultiBotClient({
      config,
      tokens,
      fetchImpl: fetchMock as unknown as typeof fetch
    });
    clientsToDispose.push(client);

    await client.verifyBotIdentity("paperclip");
    expect(client.getBotStatus("paperclip").state).toBe("online");
    expect(client.getBotStatus("paperclip").authFailed).not.toBe(true);

    // Expired interaction callback 401 must throw DiscordApiError WITHOUT tripping bot authFailed!
    await expect(
      client.respondToInteraction("paperclip", "ix-expired", "expired-tok-secret", {
        content: "Deferred reply"
      })
    ).rejects.toBeInstanceOf(DiscordApiError);

    const statusAfterCallback401 = client.getBotStatus("paperclip");
    expect(statusAfterCallback401.state).toBe("online");
    expect(statusAfterCallback401.authFailed).not.toBe(true);

    // Contrast: real Bot token 401 on channel message POST DOES trip authFailed & "attention"
    await expect(
      client.postMessage("paperclip", TEST_IDS.parentChannelId, { content: "Check auth" })
    ).rejects.toBeInstanceOf(DiscordApiError);

    const statusAfterChannel401 = client.getBotStatus("paperclip");
    expect(statusAfterChannel401.state).toBe("attention");
    expect(statusAfterChannel401.authFailed).toBe(true);
  });

  it("R3-09: BotSupervisor.runPollTick() triggers recoverPendingTaskCreations() and recoverIncompleteInboundEvents() while Paperclip bot is healthy", async () => {
    const h = makeHarness();
    const managers: PendingGatewayManager[] = [];

    const running = await runCliStart({
      config: h.config,
      env: h.env,
      discord: h.discord,
      store: h.store,
      coordinator: h.coordinator,
      disablePollTimer: true,
      logger: { log: () => {}, error: () => {} },
      createGatewaySession: (opts) =>
        new DiscordGatewaySession({
          ...opts,
          createWebSocketManager: () => {
            const mgr = new PendingGatewayManager();
            if (opts.role === "paperclip") managers.push(mgr);
            return mgr;
          }
        })
    });
    stopCallbacks.push(() => running.stop());

    managers[0]!.emit(WebSocketShardEvents.Ready);
    await running.supervisor.flushPendingCallbacks();

    // Seed an actual pending failed /task creation AND an incomplete inbound message
    vi.spyOn(h.fakePaperclip, "getIssue").mockRejectedValueOnce(new Error("readback timeout"));
    const failedTask = await h.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-poll-recover-task",
      interactionToken: "tok-poll-recover",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Recover via poll tick" }
    });
    expect(failedTask.ok).toBe(false);

    const recoverTasksSpy = vi.spyOn(h.coordinator, "recoverPendingTaskCreations");
    const recoverInboundSpy = vi.spyOn(h.coordinator, "recoverIncompleteInboundEvents");

    await running.supervisor.runPollTick();

    expect(recoverTasksSpy).toHaveBeenCalledTimes(1);
    expect(recoverInboundSpy).toHaveBeenCalledTimes(1);
    // And the pending /task was genuinely recovered and promoted to todo!
    const [createdThreadId] = [...h.discord.threads.keys()];
    const [createdIssueId] = [...h.fakePaperclip.issues.keys()];
    expect(h.store.getThreadBindingByThreadId(createdThreadId!)?.rootIssueId).toBe(createdIssueId);
    expect((await h.fakePaperclip.getIssue(createdIssueId!)).status).toBe("todo");

    // When Paperclip bot is degraded (4014), runPollTick does NOT invoke recovery helpers
    managers[0]!.emit(WebSocketShardEvents.Closed, 4014);
    await running.supervisor.flushPendingCallbacks();
    recoverTasksSpy.mockClear();
    recoverInboundSpy.mockClear();

    await running.supervisor.runPollTick();
    expect(recoverTasksSpy).not.toHaveBeenCalled();
    expect(recoverInboundSpy).not.toHaveBeenCalled();
  });

  // ============================================================================
  // R3-10: Public Error Boundary & Muse 204/Null Guard
  // ============================================================================

  it("R3-10: raw backend diagnostics & PaperclipApiError.detail NEVER leak into Discord replies across /status, /pause, /resume, /note, /task, and approval clicks", async () => {
    const h = makeHarness();
    const { issueId, threadId, approveCard } = await setupApprovedCard(h, "aaaa111");
    const marker = "PRIVATE_DIAGNOSTIC_SAMPLE";
    const secretSample = "pcp_board_leak_check_000111222";
    const bearerSecret = "secret_bearer_token_987654321";
    const makeBackendErr = (tag: string) =>
      new PaperclipApiError(
        `Paperclip API POST /internal/${tag} failed with HTTP 500`,
        500,
        "internal_error",
        {
          error: "internal_error",
          message: `${marker}-${tag} ${secretSample} Authorization: Bearer ${bearerSecret}`
        },
        `${marker}-${tag} ${secretSample} Authorization: Bearer ${bearerSecret}`
      );

    const assertNoLeakAndAudited = (interactionId: string, tag: string) => {
      const edit = h.discord.interactionEdits.find((e) => e.interactionId === interactionId);
      expect(edit, `expected interactionEdit for ${tag}`).toBeTruthy();
      expect(edit!.content).not.toContain(marker);
      expect(edit!.content).not.toContain(secretSample);
      expect(edit!.content).not.toContain(bearerSecret);
      const match = edit!.content.match(/err-[0-9a-f]{8}/);
      expect(match, `expected err- correlation ID for ${tag}`).not.toBeNull();
      const correlationId = match![0];

      const auditEntry = h.store
        .listAuditLogs({ limit: 100 })
        .find((a) => {
          if (a.action !== "interaction_backend_error") return false;
          const detail = JSON.parse(a.detailJson) as Record<string, unknown>;
          return detail.correlationId === correlationId;
        });
      expect(auditEntry, `expected audit_log entry for ${tag}`).toBeTruthy();
      const parsedDetail = JSON.parse(auditEntry!.detailJson) as Record<string, unknown>;
      expect(String(parsedDetail.error)).toContain(`${marker}-${tag}`);
      expect(String(parsedDetail.error)).not.toContain(secretSample);
      expect(String(parsedDetail.error)).not.toContain(bearerSecret);
    };

    // 1. /status
    vi.spyOn(h.fakePaperclip, "getIssue").mockRejectedValueOnce(makeBackendErr("status"));
    await h.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-10-status",
      interactionToken: "tok-r3-10-status",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "status",
      options: {}
    });
    assertNoLeakAndAudited("ix-r3-10-status", "status");

    // 2. /pause
    vi.spyOn(h.fakePaperclip, "pauseIssueTree").mockRejectedValueOnce(makeBackendErr("pause"));
    await h.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-10-pause",
      interactionToken: "tok-r3-10-pause",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: { reason: "test" }
    });
    assertNoLeakAndAudited("ix-r3-10-pause", "pause");

    // 3. /resume
    vi.spyOn(h.fakePaperclip, "getTreeControlState").mockRejectedValueOnce(makeBackendErr("resume"));
    await h.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-10-resume",
      interactionToken: "tok-r3-10-resume",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    assertNoLeakAndAudited("ix-r3-10-resume", "resume");

    // 4. /note
    vi.spyOn(h.fakePaperclip, "postComment").mockRejectedValueOnce(makeBackendErr("note"));
    await h.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-10-note",
      interactionToken: "tok-r3-10-note",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "note",
      options: { content: "Operator supplement" }
    });
    assertNoLeakAndAudited("ix-r3-10-note", "note");

    // 5. /task
    vi.spyOn(h.fakePaperclip, "createIssue").mockRejectedValueOnce(makeBackendErr("task"));
    await h.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-10-task",
      interactionToken: "tok-r3-10-task",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Should sanitize backend error" }
    });
    assertNoLeakAndAudited("ix-r3-10-task", "task");

    // 6. Approval button click (submitHumanExecutionDecision backend failure)
    vi.spyOn(h.fakePaperclip, "submitHumanExecutionDecision").mockRejectedValueOnce(
      makeBackendErr("approval")
    );
    await h.coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-r3-10-approval",
      interactionToken: "tok-r3-10-approval",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: approveCard.discordMessageId!,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${approveCard.nonce}`
    });
    assertNoLeakAndAudited("ix-r3-10-approval", "approval");
    expect((await h.fakePaperclip.getIssue(issueId)).status).not.toBe("done");
  });

  it("R3-10: PaperclipHttpClient handles GET .../muse-binding { binding: null }, POST .../revoke 204 No Content, and keeps PaperclipApiError.message free of raw diagnostic body", async () => {
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/muse-binding") && init?.method === "GET") {
        return new Response(JSON.stringify({ enabled: false, binding: null }), {
          status: 200,
          headers: { "Content-Type": "application/json" }
        });
      }
      if (url.endsWith("/muse-binding/revoke") && init?.method === "POST") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/muse-binding/attest-stop") && init?.method === "POST") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/muse-binding/attest-detector-cleanup") && init?.method === "POST") {
        return new Response(null, { status: 204 });
      }
      if (url.includes("/api/issues/")) {
        return new Response(
          JSON.stringify({
            error: "db_timeout",
            message: "PRIVATE_DIAGNOSTIC_SAMPLE postgres host=10.0.0.5"
          }),
          { status: 503, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("not found", { status: 404 });
    });

    const client = new PaperclipHttpClient({
      baseUrl: "http://127.0.0.1:3100",
      boardToken: TEST_IDS.boardToken,
      fetchImpl: fetchMock as unknown as typeof fetch
    });

    // { binding: null } MUST return null, NOT the outer wrapper object!
    const binding = await client.getMuseBinding(TEST_IDS.companyId, TEST_IDS.bots.muse.agentId);
    expect(binding).toBeNull();

    // 204 No Content MUST NOT throw TypeError!
    const revoked = await client.revokeMuseBinding(
      TEST_IDS.companyId,
      TEST_IDS.bots.muse.agentId,
      "Operator revoke"
    );
    expect(revoked.revoked).toBe(true);
    expect(revoked.externalStopConfirmed).toBe(false);
    expect(revoked.cancelledRunIds).toEqual([]);

    const stopped = await client.attestMuseStop({
      companyId: TEST_IDS.companyId,
      agentId: TEST_IDS.bots.muse.agentId,
      stopBoundary: "systemd:stop",
      expectedRevision: 2
    });
    expect(stopped.externalStopConfirmed).toBe(true);
    expect(stopped.revision).toBe(3);

    const cleaned = await client.attestMuseDetectorCleanup({
      companyId: TEST_IDS.companyId,
      agentId: TEST_IDS.bots.muse.agentId,
      observationSha256: "a".repeat(64),
      expectedRevision: 3
    });
    expect(cleaned.detectorCleanupObservationSha256).toBe("a".repeat(64));
    expect(cleaned.revision).toBe(4);

    // Raw backend diagnostic body stays in err.detail, NEVER in err.message
    let caught: unknown;
    try {
      await client.getIssue("issue-err-check");
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PaperclipApiError);
    const apiErr = caught as PaperclipApiError;
    expect(apiErr.status).toBe(503);
    expect(apiErr.errorCode).toBe("db_timeout");
    expect(apiErr.message).not.toContain("PRIVATE_DIAGNOSTIC_SAMPLE");
    expect(apiErr.detail).toContain("PRIVATE_DIAGNOSTIC_SAMPLE");
  });

  // ============================================================================
  // R3-11: Staged /task Recovery on Real Temp SQLite Close & Reopen
  // ============================================================================

  it("R3-11: /task develop readback failure keeps backlog + failed lease; real temp SQLite close/reopen + recoverOnStartup() reuses 1 thread & 1 issue (0 orphans) and promotes backlog -> todo", async () => {
    const dbPath = makeTempDbPath("pdt-r3-11-recover-");
    const h1 = makeHarness({ dbPath });

    vi.spyOn(h1.fakePaperclip, "getIssue").mockRejectedValueOnce(
      new Error("readback timeout after createIssue")
    );

    const res = await h1.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-11-dev",
      interactionToken: "tok-r3-11-dev",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Staged SQLite recovery task" }
    });

    expect(res.ok).toBe(false);
    expect(h1.discord.threads.size).toBe(1);
    expect(h1.fakePaperclip.issues.size).toBe(1);

    const [createdThreadId] = [...h1.discord.threads.keys()];
    const [createdIssueId] = [...h1.fakePaperclip.issues.keys()];
    expect((await h1.fakePaperclip.getIssue(createdIssueId!)).status).toBe("backlog");
    expect(h1.store.getThreadBindingByThreadId(createdThreadId!)).toBeNull();

    const incompleteBefore = h1.store.listIncompleteInboundEvents();
    expect(incompleteBefore).toHaveLength(1);
    expect(incompleteBefore[0]!.targetKind).toBe("slash_task");
    expect(incompleteBefore[0]!.status).toBe("failed");
    expect(incompleteBefore[0]!.createdThreadId).toBe(createdThreadId);
    expect(incompleteBefore[0]!.createdIssueId).toBe(createdIssueId);

    // Close & reopen real temp SQLite on the exact same DB path
    h1.store.close();
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config: h1.config,
      paperclip: h1.fakePaperclip,
      discord: h1.discord,
      store: store2,
      env: h1.env,
      now: h1.clock.now
    });

    const summary = await coord2.recoverOnStartup();
    expect(summary.recoveredTasks).toBe(1);

    // Strictly 1 thread, 1 issue (0 orphans), verified thread_binding, promoted backlog -> todo!
    expect(h1.discord.threads.size).toBe(1);
    expect(h1.fakePaperclip.issues.size).toBe(1);
    const recoveredBinding = store2.getThreadBindingByThreadId(createdThreadId!);
    expect(recoveredBinding?.rootIssueId).toBe(createdIssueId);
    expect(recoveredBinding?.status).toBe("active");
    expect((await h1.fakePaperclip.getIssue(createdIssueId!)).status).toBe("todo");
    expect(store2.listIncompleteInboundEvents()).toHaveLength(0);

    // Repeat recoverOnStartup() is strictly idempotent (0 duplicate wakeups/issues/threads)
    const wakeupsAfterFirst = h1.fakePaperclip.wakeupCalls.length;
    const summary2 = await coord2.recoverOnStartup();
    expect(summary2.recoveredTasks).toBe(0);
    expect(h1.discord.threads.size).toBe(1);
    expect(h1.fakePaperclip.issues.size).toBe(1);
    expect(h1.fakePaperclip.wakeupCalls.length).toBe(wakeupsAfterFirst);
  });

  it("R3-11: recovery after restart refuses promotion when readback reveals missing/invalid policy, and marks 'ignored' without promoting when user authorization was revoked", async () => {
    // Case A: Invalid/missing policy on readback after restart -> stays in backlog!
    const dbPathA = makeTempDbPath("pdt-r3-11-policy-");
    const hA = makeHarness({ dbPath: dbPathA });

    vi.spyOn(hA.fakePaperclip, "getIssue").mockRejectedValueOnce(new Error("readback timeout"));
    const resA = await hA.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-11-bad-policy",
      interactionToken: "tok-r3-11-bad-policy",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Policy tampered before restart" }
    });
    expect(resA.ok).toBe(false);

    const [threadIdA] = [...hA.discord.threads.keys()];
    const [issueIdA] = [...hA.fakePaperclip.issues.keys()];
    // Strip executionPolicy on server before restart
    hA.fakePaperclip.issues.get(issueIdA!)!.executionPolicy = undefined;

    hA.store.close();
    const storeA2 = new StateStore(dbPathA);
    openStores.push(storeA2);
    const coordA2 = new TeamCoordinator({
      config: hA.config,
      paperclip: hA.fakePaperclip,
      discord: hA.discord,
      store: storeA2,
      env: hA.env,
      now: hA.clock.now
    });

    await coordA2.recoverOnStartup();

    expect(hA.discord.threads.size).toBe(1);
    expect(hA.fakePaperclip.issues.size).toBe(1);
    expect((await hA.fakePaperclip.getIssue(issueIdA!)).status).toBe("backlog");
    expect(storeA2.getThreadBindingByThreadId(threadIdA!)?.status).toBe("unstarted");
    expect(hA.fakePaperclip.wakeupCalls).toHaveLength(0);
    expect(
      storeA2
        .listAuditLogs({ issueId: issueIdA!, limit: 20 })
        .some((a) => a.action === "task_promote_blocked")
    ).toBe(true);

    // Case B: User authorization revoked before restart -> marks "ignored" without promoting!
    const dbPathB = makeTempDbPath("pdt-r3-11-auth-");
    const hB = makeHarness({ dbPath: dbPathB });

    vi.spyOn(hB.fakePaperclip, "getIssue").mockRejectedValueOnce(new Error("readback timeout"));
    const resB = await hB.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r3-11-revoked-auth",
      interactionToken: "tok-r3-11-revoked-auth",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "User revoked before restart" }
    });
    expect(resB.ok).toBe(false);

    const [threadIdB] = [...hB.discord.threads.keys()];
    const [issueIdB] = [...hB.fakePaperclip.issues.keys()];
    const eventKeyB = `${TEST_IDS.guildId}:${TEST_IDS.parentChannelId}:ix:ix-r3-11-revoked-auth`;
    expect(hB.store.getInboundEvent(eventKeyB)?.status).toBe("failed");

    hB.store.close();
    const storeB2 = new StateStore(dbPathB);
    openStores.push(storeB2);
    const revokedConfig = createTestConfig({ stateDbPath: dbPathB });
    revokedConfig.discord.allowedHumanDiscordUserIds = []; // human authorization revoked!
    const coordB2 = new TeamCoordinator({
      config: revokedConfig,
      paperclip: hB.fakePaperclip,
      discord: hB.discord,
      store: storeB2,
      env: hB.env,
      now: hB.clock.now
    });

    const summaryB = await coordB2.recoverOnStartup();
    expect(summaryB.recoveredTasks).toBe(0);

    expect(hB.discord.threads.size).toBe(1);
    expect(hB.fakePaperclip.issues.size).toBe(1);
    expect((await hB.fakePaperclip.getIssue(issueIdB!)).status).toBe("backlog");
    expect(storeB2.getThreadBindingByThreadId(threadIdB!)).toBeNull();
    expect(storeB2.getInboundEvent(eventKeyB)?.status).toBe("ignored");
    expect(hB.fakePaperclip.wakeupCalls).toHaveLength(0);
    expect(
      storeB2
        .listAuditLogs({ issueId: issueIdB!, limit: 20 })
        .some(
          (a) =>
            a.action === "slash_task_recovery_rejected" && a.outcome === "authorization_revoked"
        )
    ).toBe(true);
  });
});
