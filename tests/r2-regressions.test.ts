import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InteractionResponseType, MessageFlags } from "discord-api-types/v10";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { DiscordApiError, DiscordMultiBotClient } from "../src/discord-client.js";
import { StateStore } from "../src/store.js";
import type { AdapterConfig, DiscordMessage } from "../src/types.js";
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

describe("R2-01..R2-05 Boundary Regressions (Codex Round-2 Closure)", () => {
  const tempDirs: string[] = [];
  const openStores: StateStore[] = [];
  const clientsToDispose: DiscordMultiBotClient[] = [];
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
    while (clientsToDispose.length > 0) {
      clientsToDispose.pop()?.dispose();
    }
    while (openStores.length > 0) {
      try {
        openStores.pop()?.close();
      } catch {
        // already closed in simulated restart tests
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

  function makeTempDbPath(prefix = "pdt-r2-"): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return join(dir, "state.sqlite");
  }

  function makeHarness(options?: {
    dbPath?: string;
    config?: AdapterConfig;
    envOverrides?: Record<string, string | undefined>;
    approvalTtlSeconds?: number;
    maxDiscussRounds?: number;
    initialIso?: string;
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
    const env = createTestEnv(options?.envOverrides);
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

  async function createBoundTask(
    coordinator: TeamCoordinator,
    options: {
      interactionId: string;
      interactionToken?: string;
      mode?: "develop" | "discuss" | "review";
      request?: string;
    }
  ): Promise<{ issueId: string; threadId: string }> {
    const created = await coordinator.handleInteraction({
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
        request: options.request ?? "R2 regression task"
      }
    });
    expect(created.ok).toBe(true);
    return { issueId: created.issueId!, threadId: created.threadId! };
  }

  function postHumanThreadMessage(params: {
    discord: FakeDiscordPlatform;
    coordinator: TeamCoordinator;
    threadId: string;
    content: string;
    timestamp: string;
    authorId?: string;
    mentionBots?: Array<{ id: string; username: string }>;
  }) {
    const mentions = (params.mentionBots ?? []).map((b) => ({
      id: b.id,
      username: b.username,
      bot: true
    }));
    const prefix = mentions.map((m) => `<@${m.id}>`).join(" ");
    const fullContent = prefix ? `${prefix} ${params.content}` : params.content;
    const message: DiscordMessage = params.discord.seedMessageInChannel({
      id: params.discord.nextSnowflake(),
      channelId: params.threadId,
      guildId: TEST_IDS.guildId,
      content: fullContent,
      author: {
        id: params.authorId ?? TEST_IDS.ownerDiscordUserId,
        username: "Human",
        bot: false
      },
      mentions,
      timestamp: params.timestamp
    });
    return {
      message,
      promise: params.coordinator.handleInboundMessage({
        receivedByBot: "paperclip",
        receiverHasMessageContentIntent: true,
        message
      })
    };
  }

  // ============================================================================
  // R2-01: Formal Handoff, Reviewed SHA & Re-Review Gate
  // ============================================================================

  it("R2-01: ignores child-task SHAs (reviewer & developer), reviewer quotes/citations, casual/blockquote/fenced-code/multi-SHA prose, and historical comment replays", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness({
      initialIso: "2026-12-25T10:00:00.000Z"
    });
    const { issueId, threadId } = await createBoundTask(coordinator, {
      interactionId: "ix-r2-01-ignore",
      mode: "develop",
      request: "Formal handoff separation test"
    });

    // Legitimate root developer handoff + reviewer approval for aaaa111
    fakePaperclip.submitDeveloperForReview(
      issueId,
      developer.agentId,
      "[share] Ready for review base_sha=1111111 head_sha=aaaa111"
    );
    fakePaperclip.submitReviewerDecision(
      issueId,
      actor.agentId,
      "approve",
      "[share] Code review passed for aaaa111"
    );
    await coordinator.syncAllThreads();
    await coordinator.drainOutbox();

    expect(store.getThreadBindingByThreadId(threadId)?.candidateHeadSha).toBe("aaaa111");
    expect(store.getThreadBindingByThreadId(threadId)?.reviewedHeadSha).toBe("aaaa111");
    expect([
      ...new Set(store.listOpenApprovalChallengesForIssue(issueId).map((c) => c.candidateSha))
    ]).toEqual(["aaaa111"]);

    // 1. Child-task SHA authored by reviewer AND child-task SHA authored by developer -> BOTH ignored!
    const childReviewer = fakePaperclip.createSubtask({
      rootIssueId: issueId,
      title: "Reviewer scratch notes",
      assigneeAgentId: actor.agentId
    });
    fakePaperclip.addServerComment(childReviewer.id, {
      authorAgentId: actor.agentId,
      body: "[share] Subtask notes base_sha=1111111 head_sha=bbbb221"
    });
    const childDeveloper = fakePaperclip.createSubtask({
      rootIssueId: issueId,
      title: "Developer helper spike",
      assigneeAgentId: developer.agentId
    });
    fakePaperclip.addServerComment(childDeveloper.id, {
      authorAgentId: developer.agentId,
      body: "[share] Spike repo base_sha=1111111 head_sha=bbbb222"
    });

    // 2. Reviewer quote/citation SHA on root issue -> ignored!
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: actor.agentId,
      body: "[share] Citing reference commit base_sha=1111111 head_sha=bbbb223"
    });

    // 3. Developer casual discussion (head_sha only, pdt_handoff=false, blockquote, fenced code, quoted prose, multi-SHA comparison) -> ALL ignored!
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Casual note mentioning head_sha=bbbb224 without formal handoff"
    });
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Discussion only base_sha=1111111 head_sha=bbbb225",
      kvLabels: { pdt_handoff: "false" }
    });
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Quoting another branch:\n> base_sha=1111111 head_sha=bbbb226"
    });
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Example log:\n```\nbase_sha=1111111 head_sha=bbbb227\n```"
    });
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: '[share] Saw string "base_sha=1111111 head_sha=bbbb228" in docs'
    });
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Comparing base_sha=1111111 head_sha=bbbb229 vs head_sha=bbbb22a"
    });

    // 4. Historical/backdated developer handoff comment replayed from earlier timestamp -> ignored!
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Older historical handoff base_sha=1111111 head_sha=0000111",
      createdAt: "2026-12-25T09:50:00.000Z"
    });

    // Run normal sync AND forced rescan twice
    await coordinator.syncAllThreads();
    await coordinator.syncAllThreads({ forceRescan: true });
    await coordinator.drainOutbox();

    const binding = store.getThreadBindingByThreadId(threadId)!;
    expect(binding.candidateHeadSha).toBe("aaaa111");
    expect(binding.reviewedHeadSha).toBe("aaaa111");
    expect([
      ...new Set(store.listOpenApprovalChallengesForIssue(issueId).map((c) => c.candidateSha))
    ]).toEqual(["aaaa111"]);

    const approvalCardPosts = discord.restCalls.filter(
      (c) =>
        c.operation === "postMessage" &&
        c.channelId === threadId &&
        JSON.stringify(c.payload?.components ?? []).includes("pdt:approval:")
    );
    expect(approvalCardPosts).toHaveLength(1);
    expect(approvalCardPosts[0]!.payload?.content).toContain("aaaa111");
  });

  it("R2-01: pre-approval root commit swap (aaaa111 -> bbbb222) clears reviewedHeadSha, invalidates aaaa111 card, blocks unreviewed approval & card emission, and emits bbbb222 card only after genuine reviewer re-approval", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness({
      envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.humanOwnerPersonalToken }
    });
    const { issueId, threadId } = await createBoundTask(coordinator, {
      interactionId: "ix-r2-01-swap",
      mode: "develop",
      request: "Pre-approval commit swap re-review gate"
    });

    fakePaperclip.submitDeveloperForReview(
      issueId,
      developer.agentId,
      "[share] Initial handoff base_sha=1111111 head_sha=aaaa111"
    );
    fakePaperclip.submitReviewerDecision(
      issueId,
      actor.agentId,
      "approve",
      "[share] Approved aaaa111"
    );
    await coordinator.syncAllThreads();
    await coordinator.drainOutbox();

    const getCardCalls = () =>
      discord.restCalls.filter(
        (c) =>
          c.operation === "postMessage" &&
          c.channelId === threadId &&
          JSON.stringify(c.payload?.components ?? []).includes("pdt:approval:")
      );

    expect(getCardCalls()).toHaveLength(1);
    const card1CustomId = getCardCalls()[0]!.payload!.components![0]!.components[0]!.custom_id!;
    const card1Nonce = card1CustomId.replace("pdt:approval:", "");
    const card1MsgId = store.getApprovalChallenge(card1Nonce)!.discordMessageId!;

    // Developer swaps root commit before human approves -> MUST clear reviewedHeadSha,
    // invalidate aaaa111 card, emit 0 cards for unreviewed bbbb222, and post re-review notice!
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Pushed unreviewed fix base_sha=1111111 head_sha=bbbb222"
    });
    await coordinator.syncAllThreads();
    await coordinator.syncAllThreads({ forceRescan: true });
    await coordinator.drainOutbox();

    const bindingAfterSwap = store.getThreadBindingByThreadId(threadId)!;
    expect(bindingAfterSwap.candidateHeadSha).toBe("bbbb222");
    expect(bindingAfterSwap.reviewedHeadSha).toBeNull();
    expect(store.listOpenApprovalChallengesForIssue(issueId)).toHaveLength(0);
    expect(getCardCalls()).toHaveLength(1);
    expect(
      store
        .listAuditLogs({ issueId })
        .some((a) => a.action === "approval_card_blocked_unreviewed_sha")
    ).toBe(true);

    // Clicking invalidated aaaa111 card MUST fail closed with sha_mismatch
    const staleClick = await coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-r2-01-stale-click",
      interactionToken: "tok-r2-01-stale",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: card1MsgId,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: card1CustomId
    });
    expect(staleClick.ok).toBe(false);
    expect(staleClick.reason).toBe("sha_mismatch");
    expect(fakePaperclip.humanDecisions).toHaveLength(0);

    // Even if a sync-flagged challenge for unreviewed bbbb222 is clicked before re-review,
    // handleComponentInteraction MUST reject it with reviewed_sha_mismatch!
    const unreviewedCard = await coordinator.postApprovalCard({
      threadId,
      approverDiscordUserId: TEST_IDS.ownerDiscordUserId,
      candidateSha: "bbbb222",
      createdBySync: true
    });
    const unreviewedClick = await coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-r2-01-unreviewed-click",
      interactionToken: "tok-r2-01-unrev",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: unreviewedCard.messageId,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${unreviewedCard.approveNonce}`
    });
    expect(unreviewedClick.ok).toBe(false);
    expect(unreviewedClick.reason).toBe("reviewed_sha_mismatch");
    expect(fakePaperclip.humanDecisions).toHaveLength(0);

    // Now reviewer genuinely re-reviews & approves bbbb222 -> sync emits valid card for bbbb222!
    fakePaperclip.submitReviewerDecision(
      issueId,
      actor.agentId,
      "approve",
      "[share] Re-reviewed bbbb222 and approved"
    );
    await coordinator.syncAllThreads();
    await coordinator.drainOutbox();

    const bindingAfterReReview = store.getThreadBindingByThreadId(threadId)!;
    expect(bindingAfterReReview.reviewedHeadSha).toBe("bbbb222");
    const syncCards = getCardCalls();
    const latestCardCall = syncCards[syncCards.length - 1]!;
    expect(latestCardCall.payload?.content).toContain("bbbb222");

    const validCustomId = latestCardCall.payload!.components![0]!.components[0]!.custom_id!;
    const validNonce = validCustomId.replace("pdt:approval:", "");
    const validMsgId = store.getApprovalChallenge(validNonce)!.discordMessageId!;

    const approveRes = await coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-r2-01-valid-bbb",
      interactionToken: "tok-r2-01-valid-bbb",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: validMsgId,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: validCustomId
    });
    expect(approveRes.ok).toBe(true);
    expect(fakePaperclip.humanDecisions).toHaveLength(1);
    expect(fakePaperclip.humanDecisions[0]!.tokenUsed).toBe(TEST_IDS.humanOwnerPersonalToken);
    expect((await fakePaperclip.getIssue(issueId)).status).toBe("done");

    // Sub-case B: Burst [c1(dev aaaa111), c2(rev approve -> att-1), c3(dev unreviewed bbbb222)] BEFORE first sync
    // + later casual reviewer chat on stale att-1 MUST stay blocked until genuine re-review on a fresh attempt!
    {
      const burst = makeHarness({ initialIso: "2026-12-25T10:15:00.000Z" });
      const { issueId: burstIssueId, threadId: burstThreadId } = await createBoundTask(
        burst.coordinator,
        {
          interactionId: "ix-r2-01-burst",
          mode: "develop",
          request: "Burst pre-sync commit swap guard"
        }
      );

      burst.fakePaperclip.submitDeveloperForReview(
        burstIssueId,
        developer.agentId,
        "[share] Burst handoff base_sha=1111111 head_sha=aaaa111"
      );
      burst.fakePaperclip.submitReviewerDecision(
        burstIssueId,
        actor.agentId,
        "approve",
        "[share] Approved aaaa111"
      );
      burst.fakePaperclip.addServerComment(burstIssueId, {
        authorAgentId: developer.agentId,
        body: "[share] Burst unreviewed follow-up base_sha=1111111 head_sha=bbbb222"
      });

      await burst.coordinator.syncAllThreads();
      await burst.coordinator.drainOutbox();
      expect(burst.store.getThreadBindingByThreadId(burstThreadId)?.candidateHeadSha).toBe(
        "bbbb222"
      );
      expect(burst.store.getThreadBindingByThreadId(burstThreadId)?.reviewedHeadSha).toBeNull();
      expect(burst.store.listOpenApprovalChallengesForIssue(burstIssueId)).toHaveLength(0);

      // Later casual reviewer comment on the SAME stale attempt MUST NOT bind reviewedHeadSha!
      burst.fakePaperclip.addServerComment(burstIssueId, {
        authorAgentId: actor.agentId,
        body: "[share] Saw your note, will take a look shortly"
      });
      await burst.coordinator.syncAllThreads();
      await burst.coordinator.drainOutbox();
      expect(burst.store.getThreadBindingByThreadId(burstThreadId)?.reviewedHeadSha).toBeNull();
      expect(burst.store.listOpenApprovalChallengesForIssue(burstIssueId)).toHaveLength(0);

      // Genuine re-review advancing to a new approval stage attempt binds bbbb222 cleanly
      burst.fakePaperclip.submitReviewerDecision(
        burstIssueId,
        actor.agentId,
        "approve",
        "[share] Re-reviewed bbbb222 on fresh attempt"
      );
      await burst.coordinator.syncAllThreads();
      await burst.coordinator.drainOutbox();
      expect(burst.store.getThreadBindingByThreadId(burstThreadId)?.reviewedHeadSha).toBe(
        "bbbb222"
      );
      expect(
        burst.store
          .listOpenApprovalChallengesForIssue(burstIssueId)
          .some((c) => c.candidateSha === "bbbb222")
      ).toBe(true);
    }

    // Sub-case C: Retracted developer handoff (deletedAt set, even with kvLabels) MUST NEVER bind reviewedHeadSha!
    {
      const retracted = makeHarness({ initialIso: "2026-12-25T10:30:00.000Z" });
      const { issueId: retIssueId, threadId: retThreadId } = await createBoundTask(
        retracted.coordinator,
        {
          interactionId: "ix-r2-01-retracted",
          mode: "develop",
          request: "Retracted handoff guard"
        }
      );

      const handoffComment = retracted.fakePaperclip.addServerComment(retIssueId, {
        authorAgentId: developer.agentId,
        body: "[share] Handoff to be retracted base_sha=1111111 head_sha=eeee555",
        kvLabels: { base_sha: "1111111", head_sha: "eeee555" }
      });
      await retracted.coordinator.syncAllThreads();
      await retracted.coordinator.drainOutbox();
      expect(retracted.store.getThreadBindingByThreadId(retThreadId)?.handoffCommentId).toBe(
        handoffComment.id
      );

      // Soft-delete the developer handoff comment before reviewer approves
      retracted.fakePaperclip.deleteServerComment(retIssueId, handoffComment.id);
      retracted.fakePaperclip.submitReviewerDecision(
        retIssueId,
        actor.agentId,
        "approve",
        "[share] Approved after handoff was retracted"
      );
      await retracted.coordinator.syncAllThreads({ forceRescan: true });
      await retracted.coordinator.drainOutbox();

      expect(retracted.store.getThreadBindingByThreadId(retThreadId)?.reviewedHeadSha).toBeNull();
      expect(retracted.store.listOpenApprovalChallengesForIssue(retIssueId)).toHaveLength(0);
    }
  });

  it("R2-01: rejects approval clicks with missing repoAlias, missing stageAttemptId, or stale stage with explicit reason and zero admin/bot impersonation", async () => {
    // Sub-case 1: Missing repoAlias & repo_alias_mismatch
    {
      const { config, fakePaperclip, discord, store, coordinator } = makeHarness({
        envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.humanOwnerPersonalToken }
      });
      const { issueId, threadId } = await createBoundTask(coordinator, {
        interactionId: "ix-r2-01-repo",
        mode: "develop"
      });
      fakePaperclip.submitDeveloperForReview(
        issueId,
        developer.agentId,
        "[share] base_sha=1111111 head_sha=aaaa111"
      );
      fakePaperclip.submitReviewerDecision(issueId, actor.agentId, "approve", "[share] LGTM");
      await coordinator.syncAllThreads();
      await coordinator.drainOutbox();

      const openApprove = store
        .listOpenApprovalChallengesForIssue(issueId)
        .find((c) => c.action === "approve")!;

      // Clear configured repoAlias -> click MUST fail closed with missing_repo_alias
      config.projects.demo!.repoAlias = "";
      const missingRepoClick = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-r2-01-missing-repo",
        interactionToken: "tok-missing-repo",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: openApprove.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${openApprove.nonce}`
      });
      expect(missingRepoClick.ok).toBe(false);
      expect(missingRepoClick.reason).toBe("missing_repo_alias");
      expect(
        discord.interactionResponses.find((r) => r.interactionId === "ix-r2-01-missing-repo")
          ?.content
      ).toContain("missing_repo_alias");
      expect(fakePaperclip.humanDecisions).toHaveLength(0);

      // Restore repoAlias, inject mismatched issue.metadata.repoAlias -> MUST fail closed with repo_alias_mismatch
      config.projects.demo!.repoAlias = "demo-repo";
      fakePaperclip.issues.get(issueId)!.metadata = { repoAlias: "other-repo" };
      const mismatchRepoClick = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-r2-01-mismatch-repo",
        interactionToken: "tok-mismatch-repo",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: openApprove.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${openApprove.nonce}`
      });
      expect(mismatchRepoClick.ok).toBe(false);
      expect(mismatchRepoClick.reason).toBe("repo_alias_mismatch");
      expect(fakePaperclip.humanDecisions).toHaveLength(0);
    }

    // Sub-case 2: Missing stageAttemptId (both on sync card emission AND on click) + stale stage
    {
      const { fakePaperclip, discord, store, coordinator } = makeHarness({
        envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.humanOwnerPersonalToken }
      });
      const { issueId, threadId } = await createBoundTask(coordinator, {
        interactionId: "ix-r2-01-attempt",
        mode: "develop"
      });
      fakePaperclip.submitDeveloperForReview(
        issueId,
        developer.agentId,
        "[share] base_sha=1111111 head_sha=aaaa111"
      );
      fakePaperclip.submitReviewerDecision(issueId, actor.agentId, "approve", "[share] LGTM");

      // Strip currentStageAttemptId BEFORE sync -> 0 approval cards emitted!
      const liveIssue = fakePaperclip.issues.get(issueId)!;
      const savedAttemptId = liveIssue.executionState!.currentStageAttemptId!;
      liveIssue.executionState!.currentStageAttemptId = null;

      await coordinator.syncAllThreads();
      await coordinator.drainOutbox();
      expect(store.listOpenApprovalChallengesForIssue(issueId)).toHaveLength(0);
      expect(store.getThreadBindingByThreadId(threadId)?.reviewedStageAttemptId).toBeNull();
      expect(
        discord
          .getChannelMessages(threadId)
          .some((m) => m.content.includes("currentStageAttemptId"))
      ).toBe(true);

      // Restore valid attemptId -> sync emits card cleanly
      liveIssue.executionState!.currentStageAttemptId = savedAttemptId;
      await coordinator.syncAllThreads();
      await coordinator.drainOutbox();
      const openApprove = store
        .listOpenApprovalChallengesForIssue(issueId)
        .find((c) => c.action === "approve")!;
      expect(openApprove).toBeDefined();

      // Now strip currentStageAttemptId right before click -> rejected with missing_stage_attempt_id!
      liveIssue.executionState!.currentStageAttemptId = "";
      const missingAttemptClick = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-r2-01-missing-attempt",
        interactionToken: "tok-missing-attempt",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: openApprove.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${openApprove.nonce}`
      });
      expect(missingAttemptClick.ok).toBe(false);
      expect(missingAttemptClick.reason).toBe("missing_stage_attempt_id");
      expect(
        discord.interactionResponses.find((r) => r.interactionId === "ix-r2-01-missing-attempt")
          ?.content
      ).toContain("missing_stage_attempt_id");

      // Stale stage (issue moved back to review stage) -> rejected with stage_mismatch!
      liveIssue.executionState!.currentStageAttemptId = savedAttemptId;
      liveIssue.executionState!.currentStageId = "stage-review-1";
      liveIssue.executionState!.currentStageType = "review";
      liveIssue.executionState!.currentStageIndex = 0;
      const staleStageClick = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-r2-01-stale-stage",
        interactionToken: "tok-stale-stage",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: openApprove.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${openApprove.nonce}`
      });
      expect(staleStageClick.ok).toBe(false);
      expect(staleStageClick.reason).toBe("stage_mismatch");
      expect(fakePaperclip.humanDecisions).toHaveLength(0);
    }

    // Sub-case 3: Board/admin token configured as human personal token -> ZERO impersonation!
    {
      const { fakePaperclip, discord, store, coordinator } = makeHarness({
        envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.boardToken }
      });
      const { issueId, threadId } = await createBoundTask(coordinator, {
        interactionId: "ix-r2-01-no-impersonate",
        mode: "develop"
      });
      fakePaperclip.submitDeveloperForReview(
        issueId,
        developer.agentId,
        "[share] base_sha=1111111 head_sha=aaaa111"
      );
      fakePaperclip.submitReviewerDecision(issueId, actor.agentId, "approve", "[share] LGTM");
      await coordinator.syncAllThreads();
      await coordinator.drainOutbox();

      const openApprove = store
        .listOpenApprovalChallengesForIssue(issueId)
        .find((c) => c.action === "approve")!;
      const res = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-r2-01-no-imp-click",
        interactionToken: "tok-no-imp",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: openApprove.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${openApprove.nonce}`
      });
      expect(res.ok).toBe(true);
      expect(res.reason).toBe("degraded_to_authenticated_human_handoff");
      expect(fakePaperclip.humanDecisions).toHaveLength(0);
      expect(
        discord.interactionResponses.find((r) => r.interactionId === "ix-r2-01-no-imp-click")
          ?.content
      ).toContain("禁止由管理员或 Bot 凭据代签");
    }
  });

  // ============================================================================
  // R2-02: Zero-Loss Thread Reply Recovery on Real Temp SQLite Close & Reopen
  // ============================================================================

  it("R2-02: interleaved thread reply failures (A fails, B succeeds, C fails, D succeeds) survive real temp SQLite close/reopen and repeated recovery with exact 1,1,1,1 delivery", async () => {
    const dbPath = makeTempDbPath("pdt-r2-02-abcd-");
    const clock = createVirtualClock("2026-12-25T11:00:00.000Z");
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

    const { issueId, threadId } = await createBoundTask(coord1, {
      interactionId: "ix-r2-02-abcd",
      mode: "develop"
    });

    const origPostComment = fakePaperclip.postComment.bind(fakePaperclip);
    const postSpy = vi
      .spyOn(fakePaperclip, "postComment")
      .mockImplementation(async (targetIssueId, input) => {
        if (input.body.includes("msg-A-fail") || input.body.includes("msg-C-fail")) {
          throw new Error("Simulated transient Paperclip write outage");
        }
        return origPostComment(targetIssueId, input);
      });

    // A (fails), B (succeeds), C (fails), D (succeeds)
    clock.advanceMs(1000);
    const sentA = postHumanThreadMessage({
      discord,
      coordinator: coord1,
      threadId,
      content: "msg-A-fail",
      timestamp: clock.nowIso()
    });
    await expect(sentA.promise).rejects.toThrow("Simulated transient Paperclip write outage");

    clock.advanceMs(1000);
    const sentB = postHumanThreadMessage({
      discord,
      coordinator: coord1,
      threadId,
      content: "msg-B-ok",
      timestamp: clock.nowIso()
    });
    expect((await sentB.promise).action).toBe("thread_reply_recorded");

    clock.advanceMs(1000);
    const sentC = postHumanThreadMessage({
      discord,
      coordinator: coord1,
      threadId,
      content: "msg-C-fail",
      timestamp: clock.nowIso()
    });
    await expect(sentC.promise).rejects.toThrow("Simulated transient Paperclip write outage");

    clock.advanceMs(1000);
    const sentD = postHumanThreadMessage({
      discord,
      coordinator: coord1,
      threadId,
      content: "msg-D-ok",
      timestamp: clock.nowIso()
    });
    expect((await sentD.promise).action).toBe("thread_reply_recorded");

    // Watermark MUST NOT have jumped past failed A!
    expect(store1.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBeNull();
    expect(store1.listIncompleteInboundEvents(clock.nowIso())).toHaveLength(2);

    // Truly close SQLite DB & destroy coord1 (simulate full process restart)
    store1.close();
    postSpy.mockRestore();

    // Reopen fresh StateStore + TeamCoordinator on the EXACT SAME temp SQLite file
    clock.advanceMs(5000);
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

    // Run recoverOnStartup() & backfillInboundThreads() TWICE (repeated recovery idempotency!)
    await coord2.recoverOnStartup();
    await coord2.backfillInboundThreads();
    await coord2.recoverOnStartup();
    await coord2.backfillInboundThreads();

    const comments = await fakePaperclip.listComments(issueId, { order: "asc", limit: 100 });
    expect(comments.filter((c) => c.body.includes("msg-A-fail"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("msg-B-ok"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("msg-C-fail"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("msg-D-ok"))).toHaveLength(1);

    // Contiguous watermark is now at D and 0 incomplete inbound events remain!
    expect(store2.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(
      sentD.message.id
    );
    expect(store2.listIncompleteInboundEvents(clock.nowIso())).toHaveLength(0);
  });

  it("R2-02: permission revocation before recovery rejects failed message E as ignored, logs inbound_recovery_rejected, writes 0 comments for E, and unblocks contiguous watermark", async () => {
    const dbPath = makeTempDbPath("pdt-r2-02-revoke-");
    const clock = createVirtualClock("2026-12-25T11:30:00.000Z");
    const configBeforeRevoke = createTestConfig({ stateDbPath: dbPath });
    configBeforeRevoke.discord.allowedHumanDiscordUserIds = [
      TEST_IDS.ownerDiscordUserId,
      TEST_IDS.secondHumanDiscordUserId
    ];
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config: configBeforeRevoke, now: clock.now });

    const store1 = new StateStore(dbPath);
    openStores.push(store1);
    const coord1 = new TeamCoordinator({
      config: configBeforeRevoke,
      paperclip: fakePaperclip,
      discord,
      store: store1,
      env,
      now: clock.now
    });

    const { issueId, threadId } = await createBoundTask(coord1, {
      interactionId: "ix-r2-02-revoke",
      mode: "develop"
    });

    // Second human sends E (fails Paperclip write)
    vi.spyOn(fakePaperclip, "postComment").mockRejectedValueOnce(
      new Error("Temporary outage during E")
    );
    clock.advanceMs(1000);
    const sentE = postHumanThreadMessage({
      discord,
      coordinator: coord1,
      threadId,
      authorId: TEST_IDS.secondHumanDiscordUserId,
      content: "msg-E-from-soon-revoked-user",
      timestamp: clock.nowIso()
    });
    await expect(sentE.promise).rejects.toThrow("Temporary outage during E");

    // Authorized owner sends F (succeeds, but watermark stays blocked behind E)
    clock.advanceMs(1000);
    const sentF = postHumanThreadMessage({
      discord,
      coordinator: coord1,
      threadId,
      authorId: TEST_IDS.ownerDiscordUserId,
      content: "msg-F-from-owner-ok",
      timestamp: clock.nowIso()
    });
    expect((await sentF.promise).action).toBe("thread_reply_recorded");
    expect(store1.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBeNull();

    // Seed an offline message G from owner posted after F before restart
    clock.advanceMs(1000);
    const msgGId = discord.nextSnowflake();
    discord.seedMessageInChannel({
      id: msgGId,
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "msg-G-offline-from-owner",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: clock.nowIso()
    });

    // Close DB and restart with secondHumanDiscordUserId REMOVED from allowedHumanDiscordUserIds!
    store1.close();
    const configAfterRevoke = createTestConfig({ stateDbPath: dbPath });
    configAfterRevoke.discord.allowedHumanDiscordUserIds = [TEST_IDS.ownerDiscordUserId];

    clock.advanceMs(5000);
    const store2 = new StateStore(dbPath);
    openStores.push(store2);
    const coord2 = new TeamCoordinator({
      config: configAfterRevoke,
      paperclip: fakePaperclip,
      discord,
      store: store2,
      env,
      now: clock.now
    });

    await coord2.recoverOnStartup();
    await coord2.backfillInboundThreads();

    // E MUST have 0 writes in Paperclip; F and G each have exactly 1!
    const comments = await fakePaperclip.listComments(issueId, { order: "asc", limit: 100 });
    expect(comments.filter((c) => c.body.includes("msg-E-from-soon-revoked-user"))).toHaveLength(0);
    expect(comments.filter((c) => c.body.includes("msg-F-from-owner-ok"))).toHaveLength(1);
    expect(comments.filter((c) => c.body.includes("msg-G-offline-from-owner"))).toHaveLength(1);

    // E's lease record is marked "ignored" and audit logged as inbound_recovery_rejected!
    const eventKeyE = `${TEST_IDS.guildId}:${threadId}:${sentE.message.id}`;
    const leaseE = store2.getInboundEventLease(eventKeyE);
    expect(leaseE?.status).toBe("ignored");

    const rejectionAudit = store2
      .listAuditLogs({ limit: 50 })
      .find(
        (a) =>
          a.threadId === threadId &&
          a.action === "inbound_recovery_rejected" &&
          a.actorId === TEST_IDS.secondHumanDiscordUserId &&
          a.outcome === "authorization_revoked"
      );
    expect(rejectionAudit).toBeDefined();
    expect(JSON.parse(rejectionAudit!.detailJson).reason).toBe("authorization_revoked");

    // Contiguous watermark is UNBLOCKED and advanced past F all the way to G!
    expect(store2.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(msgGId);
    expect(store2.listIncompleteInboundEvents(clock.nowIso())).toHaveLength(0);

    // Sub-case B: Legacy target_kind = 'thread_message' failed row (upgraded 4f4ab82 DB)
    // MUST block contiguous watermark advancement until recovered!
    clock.advanceMs(1000);
    const legacyMsgId = discord.nextSnowflake();
    discord.seedMessageInChannel({
      id: legacyMsgId,
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "msg-H-legacy-thread-message",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: clock.nowIso()
    });
    const legacyLease = store2.acquireInboundEventLease({
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: legacyMsgId,
      authorId: TEST_IDS.ownerDiscordUserId,
      content: "msg-H-legacy-thread-message",
      hasFullContent: true,
      receivedByBot: "paperclip",
      leaseOwner: "legacy-worker-4f4ab82",
      targetKind: "thread_message",
      threadId,
      rootIssueId: issueId,
      nowIso: clock.nowIso()
    });
    expect(legacyLease.outcome).toBe("acquired");
    store2.releaseInboundEventLease(
      legacyLease.eventKey,
      "legacy-worker-4f4ab82",
      "failed",
      clock.nowIso(),
      "Legacy 4f4ab82 transient failure"
    );

    // Newer thread_reply succeeds, but contiguous watermark MUST stay at msgGId behind failed legacyMsgId!
    clock.advanceMs(1000);
    const sentI = postHumanThreadMessage({
      discord,
      coordinator: coord2,
      threadId,
      authorId: TEST_IDS.ownerDiscordUserId,
      content: "msg-I-newer-thread-reply",
      timestamp: clock.nowIso()
    });
    expect((await sentI.promise).action).toBe("thread_reply_recorded");
    expect(store2.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(msgGId);

    // Recovering replays legacy 'thread_message' exactly once and advances watermark to sentI!
    await coord2.recoverOnStartup();
    const commentsAfterLegacy = await fakePaperclip.listComments(issueId, {
      order: "asc",
      limit: 100
    });
    expect(
      commentsAfterLegacy.filter((c) => c.body.includes("msg-H-legacy-thread-message"))
    ).toHaveLength(1);
    expect(
      commentsAfterLegacy.filter((c) => c.body.includes("msg-I-newer-thread-reply"))
    ).toHaveLength(1);
    expect(store2.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(
      sentI.message.id
    );

    // Sub-case C: Paused thread MUST stay completely untouched during backfillInboundThreads()
    // (no wake leak on partially-failed thread_reply AND no 409 pause-alert spam for unposted messages)!
    clock.advanceMs(1000);
    vi.spyOn(fakePaperclip, "assignAndWake").mockRejectedValueOnce(
      new Error("Temporary wakeup error after comment succeeded")
    );
    vi.spyOn(fakePaperclip, "wakeAgent").mockRejectedValueOnce(
      new Error("Temporary wakeup error after comment succeeded")
    );
    const sentJ = postHumanThreadMessage({
      discord,
      coordinator: coord2,
      threadId,
      authorId: TEST_IDS.ownerDiscordUserId,
      content: "msg-J-partial-wake-fail",
      mentionBots: [{ id: actor.userId, username: "Codex" }],
      timestamp: clock.nowIso()
    });
    await expect(sentJ.promise).rejects.toThrow("Temporary wakeup error after comment succeeded");

    // Pause thread, then seed an unposted message K in Discord thread history
    const pauseRes = await coord2.handleInteraction({
      kind: "command",
      interactionId: "ix-r2-02-pause",
      interactionToken: "tok-r2-02-pause",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: { reason: "Pause before backfill check" }
    });
    expect(pauseRes.ok).toBe(true);

    clock.advanceMs(1000);
    const msgKId = discord.nextSnowflake();
    discord.seedMessageInChannel({
      id: msgKId,
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "msg-K-posted-while-paused",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: clock.nowIso()
    });

    const wakesWhilePausedBefore = fakePaperclip.wakeupCalls.length;
    const threadMsgsWhilePausedBefore = discord.getChannelMessages(threadId).length;
    expect(await coord2.backfillInboundThreads()).toBe(0);
    await coord2.recoverOnStartup();

    // Strictly ZERO wakeups, ZERO comments for K, and ZERO 409 pause alert spam while paused!
    expect(fakePaperclip.wakeupCalls.length).toBe(wakesWhilePausedBefore);
    expect(discord.getChannelMessages(threadId).length).toBe(threadMsgsWhilePausedBefore);
    expect(
      (await fakePaperclip.listComments(issueId, { order: "asc", limit: 100 })).filter((c) =>
        c.body.includes("msg-K-posted-while-paused")
      )
    ).toHaveLength(0);

    // After /resume, recovery completes J's wake WITHOUT duplicating J's comment AND backfills K cleanly!
    const resumeRes = await coord2.handleInteraction({
      kind: "command",
      interactionId: "ix-r2-02-resume",
      interactionToken: "tok-r2-02-resume",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeRes.ok).toBe(true);

    await coord2.backfillInboundThreads();
    const commentsAfterResume = await fakePaperclip.listComments(issueId, {
      order: "asc",
      limit: 100
    });
    expect(
      commentsAfterResume.filter((c) => c.body.includes("msg-J-partial-wake-fail"))
    ).toHaveLength(1);
    expect(
      commentsAfterResume.filter((c) => c.body.includes("msg-K-posted-while-paused"))
    ).toHaveLength(1);
    expect(
      fakePaperclip.wakeupCalls
        .slice(wakesWhilePausedBefore)
        .some((w) => w.agentId === actor.agentId)
    ).toBe(true);
    expect(store2.getThreadBindingByThreadId(threadId)?.lastInboundDiscordMessageId).toBe(msgKId);
  });

  // ============================================================================
  // R2-03: Exact Delegated Child Task Registry & Live Invalidation
  // ============================================================================

  it("R2-03: @Codex wakes ONLY the persisted delegated child (never an ordinary unbound sibling) and deactivates on terminal (done), reassignment, or org/project mismatch", async () => {
    // Sub-case 1: Multiple child tasks for same agent + terminal ("done") invalidation
    {
      const { clock, fakePaperclip, discord, store, coordinator } = makeHarness();
      fakePaperclip.deferConcurrentExecutionOnSameIssue = true;

      const { issueId: rootIssueId, threadId } = await createBoundTask(coordinator, {
        interactionId: "ix-r2-03-multi",
        mode: "discuss",
        request: "Delegated child exact registry test"
      });

      const delegated = store.getActiveDelegatedChildTask(rootIssueId, actor.agentId);
      expect(delegated).not.toBeNull();
      const delegatedChildId = delegated!.childIssueId;

      // Create an ordinary unbound sibling owned by the SAME agent (Codex) under the SAME rootIssueId
      const ordinarySibling = fakePaperclip.createSubtask({
        rootIssueId,
        title: "Unbound ordinary sibling owned by Codex",
        assigneeAgentId: actor.agentId
      });

      // Mentioning @Codex MUST wake ONLY the persisted delegated child, NEVER ordinarySibling!
      const wakesBeforeMention = fakePaperclip.wakeupCalls.length;
      clock.advanceMs(1000);
      await postHumanThreadMessage({
        discord,
        coordinator,
        threadId,
        content: "Clarify your proposal on the active discussion",
        mentionBots: [{ id: actor.userId, username: "Codex" }],
        timestamp: clock.nowIso()
      }).promise;

      const mentionTargets = fakePaperclip.wakeupCalls
        .slice(wakesBeforeMention)
        .map((w) => w.issueId);
      expect(mentionTargets).toContain(delegatedChildId);
      expect(mentionTargets).not.toContain(ordinarySibling.id);

      // Mark delegated child terminal ("done") -> live check MUST deactivate it and NEVER wake ordinarySibling!
      fakePaperclip.issues.get(delegatedChildId)!.status = "done";
      // Free root execution lock so fallback safely wakes root without creating ambiguity
      fakePaperclip.activeRunByIssue.clear();
      fakePaperclip.deferConcurrentExecutionOnSameIssue = false;

      const wakesBeforeDone = fakePaperclip.wakeupCalls.length;
      clock.advanceMs(1000);
      await postHumanThreadMessage({
        discord,
        coordinator,
        threadId,
        content: "Follow up after delegated child finished",
        mentionBots: [{ id: actor.userId, username: "Codex" }],
        timestamp: clock.nowIso()
      }).promise;

      expect(store.getActiveDelegatedChildTask(rootIssueId, actor.agentId)).toBeNull();
      expect(
        store
          .listAuditLogs({ limit: 50 })
          .some(
            (a) =>
              a.threadId === threadId &&
              a.action === "delegated_child_task_invalidated" &&
              a.outcome === "child_terminal"
          )
      ).toBe(true);

      const postDoneTargets = fakePaperclip.wakeupCalls.slice(wakesBeforeDone).map((w) => w.issueId);
      expect(postDoneTargets).not.toContain(delegatedChildId);
      expect(postDoneTargets).not.toContain(ordinarySibling.id);
      expect(postDoneTargets).toContain(rootIssueId);
    }

    // Sub-case 2: Reassigned child task (`assigneeAgentId` changed) + org/project mismatch invalidation
    for (const invalidationCase of [
      {
        name: "assignee_changed",
        mutate: (child: { assigneeAgentId?: string | null; companyId: string; projectId?: string | null }) => {
          child.assigneeAgentId = developer.agentId;
        },
        expectedOutcome: "assignee_changed"
      },
      {
        name: "company_mismatch",
        mutate: (child: { assigneeAgentId?: string | null; companyId: string; projectId?: string | null }) => {
          child.companyId = TEST_IDS.otherCompanyId;
        },
        expectedOutcome: "company_mismatch"
      },
      {
        name: "project_mismatch",
        mutate: (child: { assigneeAgentId?: string | null; companyId: string; projectId?: string | null }) => {
          child.projectId = TEST_IDS.otherProjectId;
        },
        expectedOutcome: "project_mismatch"
      }
    ]) {
      const { clock, fakePaperclip, discord, store, coordinator } = makeHarness();
      fakePaperclip.deferConcurrentExecutionOnSameIssue = true;

      const { issueId: rootIssueId, threadId } = await createBoundTask(coordinator, {
        interactionId: `ix-r2-03-${invalidationCase.name}`,
        mode: "discuss",
        request: `Invalidation check: ${invalidationCase.name}`
      });

      const delegatedChildId = store.getActiveDelegatedChildTask(rootIssueId, actor.agentId)!
        .childIssueId;
      const ordinarySibling = fakePaperclip.createSubtask({
        rootIssueId,
        title: `Ordinary sibling (${invalidationCase.name})`,
        assigneeAgentId: actor.agentId
      });

      invalidationCase.mutate(fakePaperclip.issues.get(delegatedChildId)!);
      fakePaperclip.activeRunByIssue.clear();
      fakePaperclip.deferConcurrentExecutionOnSameIssue = false;

      const wakesBefore = fakePaperclip.wakeupCalls.length;
      clock.advanceMs(1000);
      await postHumanThreadMessage({
        discord,
        coordinator,
        threadId,
        content: `Follow-up during ${invalidationCase.name}`,
        mentionBots: [{ id: actor.userId, username: "Codex" }],
        timestamp: clock.nowIso()
      }).promise;

      expect(store.getActiveDelegatedChildTask(rootIssueId, actor.agentId)).toBeNull();
      expect(
        store
          .listAuditLogs({ limit: 50 })
          .some(
            (a) =>
              a.threadId === threadId &&
              a.action === "delegated_child_task_invalidated" &&
              a.outcome === invalidationCase.expectedOutcome
          )
      ).toBe(true);

      const targets = fakePaperclip.wakeupCalls.slice(wakesBefore).map((w) => w.issueId);
      expect(targets).not.toContain(delegatedChildId);
      expect(targets).not.toContain(ordinarySibling.id);
      expect(targets).toContain(rootIssueId);
    }
  });

  // ============================================================================
  // R2-04: Discord Native Deferred ACK < 3000ms + Error Handling + HTTP Wire Contract
  // ============================================================================

  it("R2-04: sends deferred ACK < 3000ms BEFORE slow (3100ms) Paperclip I/O across ALL of /pause, /resume, /status, /note, approve button, and request-changes button", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness({
      envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.humanOwnerPersonalToken }
    });

    const { issueId: issue1, threadId: thread1 } = await createBoundTask(coordinator, {
      interactionId: "ix-r2-04-task1",
      mode: "develop",
      request: "Slow backend deferred ACK coverage (approve path)"
    });
    const { issueId: issue2, threadId: thread2 } = await createBoundTask(coordinator, {
      interactionId: "ix-r2-04-task2",
      mode: "develop",
      request: "Slow backend deferred ACK coverage (request_changes path)"
    });

    for (const id of [issue1, issue2]) {
      fakePaperclip.submitDeveloperForReview(
        id,
        developer.agentId,
        "[share] base_sha=1111111 head_sha=aaaa111"
      );
      fakePaperclip.submitReviewerDecision(id, actor.agentId, "approve", "[share] LGTM");
    }
    await coordinator.syncAllThreads();
    await coordinator.drainOutbox();

    const approveChallenge = store
      .listOpenApprovalChallengesForIssue(issue1)
      .find((c) => c.action === "approve")!;
    const reqChangesChallenge = store
      .listOpenApprovalChallengesForIssue(issue2)
      .find((c) => c.action === "request_changes")!;

    let elapsed = 0;
    const origPostComment = fakePaperclip.postComment.bind(fakePaperclip);
    const origGetTree = fakePaperclip.getTreeControlState.bind(fakePaperclip);
    const origPause = fakePaperclip.pauseIssueTree.bind(fakePaperclip);
    const origRelease = fakePaperclip.releaseIssueTreeHold.bind(fakePaperclip);
    const origDecision = fakePaperclip.submitHumanExecutionDecision.bind(fakePaperclip);

    vi.spyOn(fakePaperclip, "postComment").mockImplementation(async (...args) => {
      elapsed += 3100;
      return origPostComment(...args);
    });
    vi.spyOn(fakePaperclip, "getTreeControlState").mockImplementation(async (...args) => {
      elapsed += 3100;
      return origGetTree(...args);
    });
    vi.spyOn(fakePaperclip, "pauseIssueTree").mockImplementation(async (...args) => {
      elapsed += 3100;
      return origPause(...args);
    });
    vi.spyOn(fakePaperclip, "releaseIssueTreeHold").mockImplementation(async (...args) => {
      elapsed += 3100;
      return origRelease(...args);
    });
    vi.spyOn(fakePaperclip, "submitHumanExecutionDecision").mockImplementation(async (...args) => {
      elapsed += 3100;
      return origDecision(...args);
    });

    const origRespond = discord.respondToInteraction.bind(discord);
    const origEdit = discord.editOriginalInteractionResponse.bind(discord);
    const ackTimingByIx = new Map<string, { elapsed: number; deferred?: boolean }>();
    const editTimingByToken = new Map<string, number>();

    vi.spyOn(discord, "respondToInteraction").mockImplementation(async (role, ixId, tok, payload) => {
      if (!ackTimingByIx.has(ixId)) {
        ackTimingByIx.set(ixId, { elapsed, deferred: payload.deferred });
      }
      return origRespond(role, ixId, tok, payload);
    });
    vi.spyOn(discord, "editOriginalInteractionResponse").mockImplementation(async (tok, payload) => {
      editTimingByToken.set(tok, elapsed);
      return origEdit(tok, payload);
    });

    const runTimed = async (
      ixId: string,
      token: string,
      exec: () => Promise<{ ok: boolean }>
    ) => {
      elapsed = 0;
      const result = await exec();
      expect(result.ok).toBe(true);
      const ack = ackTimingByIx.get(ixId);
      expect(ack).toBeDefined();
      expect(ack!.deferred).toBe(true);
      expect(ack!.elapsed).toBeLessThan(3000);
      expect(editTimingByToken.get(token)).toBeGreaterThanOrEqual(3100);
      const finalRecord = discord.interactionResponses.find((r) => r.interactionId === ixId)!;
      expect(finalRecord.deferred).toBe(true);
      expect(finalRecord.edited).toBe(true);
      expect(finalRecord.content.length).toBeGreaterThan(0);
    };

    // 1. /note
    await runTimed("ix-r2-04-note", "tok-r2-04-note", () =>
      coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-r2-04-note",
        interactionToken: "tok-r2-04-note",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: thread1,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "note",
        options: { content: "Slow note test" }
      })
    );

    // 2. /status
    await runTimed("ix-r2-04-status", "tok-r2-04-status", () =>
      coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-r2-04-status",
        interactionToken: "tok-r2-04-status",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: thread1,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "status",
        options: {}
      })
    );

    // 3. /pause
    await runTimed("ix-r2-04-pause", "tok-r2-04-pause", () =>
      coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-r2-04-pause",
        interactionToken: "tok-r2-04-pause",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: thread1,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "pause",
        options: { reason: "Slow pause test" }
      })
    );
    expect(store.getThreadBindingByThreadId(thread1)?.status).toBe("paused");

    // 4. /resume
    await runTimed("ix-r2-04-resume", "tok-r2-04-resume", () =>
      coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-r2-04-resume",
        interactionToken: "tok-r2-04-resume",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: thread1,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "resume",
        options: {}
      })
    );
    expect(store.getThreadBindingByThreadId(thread1)?.status).toBe("active");

    // 5. Approve button
    await runTimed("ix-r2-04-approve", "tok-r2-04-approve", () =>
      coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-r2-04-approve",
        interactionToken: "tok-r2-04-approve",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: thread1,
        messageId: approveChallenge.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${approveChallenge.nonce}`
      })
    );
    expect((await fakePaperclip.getIssue(issue1)).status).toBe("done");

    // 6. Request-changes button
    await runTimed("ix-r2-04-reqchg", "tok-r2-04-reqchg", () =>
      coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-r2-04-reqchg",
        interactionToken: "tok-r2-04-reqchg",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: thread2,
        messageId: reqChangesChallenge.discordMessageId!,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${reqChangesChallenge.nonce}`
      })
    );
    expect((await fakePaperclip.getIssue(issue2)).status).toBe("in_progress");

    discord.assertAllMutationsDisableMentionsAndAttachments();
  });

  it("R2-04: slow backend timeout/exception AFTER deferred ACK still edits original response with sanitized error (zero hang, zero leaked secrets)", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness();
    const { threadId } = await createBoundTask(coordinator, {
      interactionId: "ix-r2-04-err-setup",
      mode: "develop"
    });

    const leakedSecret = "sk-live-secret-token-9876543210abcdef";
    const leakedPaperclipToken = "pcp_board_liveSecretTokenValue999999";
    let elapsed = 0;
    const ackTimes: number[] = [];

    vi.spyOn(fakePaperclip, "pauseIssueTree").mockImplementation(async () => {
      elapsed += 3100;
      throw new Error(
        `Paperclip backend timeout after 3100ms Authorization: Bearer ${leakedSecret} ${leakedPaperclipToken} PAPERCLIP_BOARD_TOKEN=${TEST_IDS.boardToken}`
      );
    });
    const origRespond = discord.respondToInteraction.bind(discord);
    vi.spyOn(discord, "respondToInteraction").mockImplementation(async (...args) => {
      ackTimes.push(elapsed);
      return origRespond(...args);
    });

    const res = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r2-04-timeout",
      interactionToken: "tok-r2-04-timeout",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: {}
    });

    expect(res.ok).toBe(false);
    expect(res.reason).toBe("backend_error");
    expect(ackTimes[0]).toBeLessThan(3000);

    const edit = discord.interactionEdits.find((e) => e.interactionToken === "tok-r2-04-timeout");
    expect(edit).toBeDefined();
    expect(edit!.content).toContain("后端超时或异常");
    expect(edit!.content).not.toContain(leakedSecret);
    expect(edit!.content).not.toContain(leakedPaperclipToken);
    expect(edit!.content).not.toContain(TEST_IDS.boardToken);
    expect(edit!.allowedMentions).toEqual({ parse: [] });

    const errorAudit = store
      .listAuditLogs({ limit: 20 })
      .find((a) => a.threadId === threadId && a.action === "interaction_backend_error");
    expect(errorAudit).toBeDefined();
    expect(errorAudit!.detailJson).not.toContain(leakedSecret);
    expect(errorAudit!.detailJson).not.toContain(leakedPaperclipToken);
    expect(errorAudit!.detailJson).not.toContain(TEST_IDS.boardToken);

    // Sub-case B: PATCH @original (editOriginalInteractionResponse) fails AFTER /pause commits on Paperclip
    // -> MUST resolve { ok: true }, keep inbound_events "completed", log sanitized interaction_edit_failed, and leak ZERO token!
    vi.restoreAllMocks();
    const secretEditToken = "tok-expired-webhook-secret-998877665544";
    vi.spyOn(discord, "editOriginalInteractionResponse").mockRejectedValueOnce(
      new DiscordApiError({
        message: `Discord PATCH /webhooks/${TEST_IDS.bots.paperclip.appId}/${secretEditToken}/messages/@original failed with HTTP 401 (token=${secretEditToken})`,
        kind: "permanent",
        botRole: "paperclip",
        status: 401
      })
    );

    const committedRes = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-r2-04-edit-fail",
      interactionToken: secretEditToken,
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: { reason: "Pause committed before edit 401" }
    });

    expect(committedRes.ok).toBe(true);
    expect(store.getThreadBindingByThreadId(threadId)?.status).toBe("paused");

    const ixEventKey = `${TEST_IDS.guildId}:${threadId}:ix:ix-r2-04-edit-fail`;
    expect(store.getInboundEventLease(ixEventKey)?.status).toBe("completed");

    const editFailedAudit = store
      .listAuditLogs({ limit: 20 })
      .find((a) => a.threadId === threadId && a.action === "interaction_edit_failed");
    expect(editFailedAudit).toBeDefined();
    expect(editFailedAudit!.detailJson).not.toContain(secretEditToken);
    expect(editFailedAudit!.detailJson).toContain("[REDACTED");
  });

  it("R2-04: DiscordMultiBotClient HTTP wire contract sends type 5 Deferred ACK, PATCH /webhooks/{appId}/{token}/messages/@original with allowed_mentions:{parse:[]} & auth:false, and masks webhook token as [REDACTED] on error", async () => {
    const config = createTestConfig();
    const tokens = createTestBotTokens();
    const secretInteractionToken = "ix-secret-webhook-token-abcdef1234567890";
    const recordedRequests: Array<{
      method: string;
      url: string;
      authorization: string | null;
      body: Record<string, unknown> | null;
    }> = [];
    let nextPatchResponse: { status: number; body: unknown } | "network_error" | null = null;

    const client = new DiscordMultiBotClient({
      config,
      tokens,
      fetchImpl: (async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const method = (init?.method ?? "GET").toUpperCase();
        const headers = new Headers(init?.headers);
        const body =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : null;
        recordedRequests.push({
          method,
          url,
          authorization: headers.get("authorization"),
          body
        });

        if (method === "POST" && url.endsWith("/callback")) {
          return new Response(null, { status: 204 });
        }
        if (method === "PATCH" && url.includes("/webhooks/")) {
          if (nextPatchResponse === "network_error") {
            nextPatchResponse = null;
            throw new Error(
              `socket hang up on /webhooks/${TEST_IDS.bots.paperclip.appId}/${secretInteractionToken}/messages/@original`
            );
          }
          if (nextPatchResponse) {
            const resp = nextPatchResponse;
            nextPatchResponse = null;
            return new Response(JSON.stringify(resp.body), {
              status: resp.status,
              headers: { "content-type": "application/json" }
            });
          }
          return new Response(JSON.stringify({ id: "msg-orig-1", content: body?.content ?? "" }), {
            status: 200,
            headers: { "content-type": "application/json" }
          });
        }
        return new Response(JSON.stringify({ message: "Not Found" }), {
          status: 404,
          headers: { "content-type": "application/json" }
        });
      }) as typeof fetch
    });
    clientsToDispose.push(client);

    // 1. Ephemeral deferred ACK -> InteractionResponseType.DeferredChannelMessageWithSource (type 5) + Ephemeral flag
    await client.respondToInteraction("paperclip", "ix-wire-1", secretInteractionToken, {
      content: "",
      deferred: true,
      ephemeral: true
    });
    const deferReq = recordedRequests[0]!;
    expect(deferReq.method).toBe("POST");
    expect(deferReq.url).toContain(`/interactions/ix-wire-1/${secretInteractionToken}/callback`);
    expect(deferReq.body).toEqual({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
      data: { flags: MessageFlags.Ephemeral }
    });

    // 2. Public deferred ACK -> type 5 with empty data object
    await client.respondToInteraction("paperclip", "ix-wire-2", secretInteractionToken, {
      content: "",
      deferred: true,
      ephemeral: false
    });
    expect(recordedRequests[1]!.body).toEqual({
      type: InteractionResponseType.DeferredChannelMessageWithSource,
      data: {}
    });

    // 3. Edit original response -> PATCH /webhooks/{appId}/{token}/messages/@original with auth:false & allowed_mentions:{parse:[]}
    await client.editOriginalInteractionResponse(secretInteractionToken, {
      content: "Updated response without mentions"
    });
    const editReq = recordedRequests[2]!;
    expect(editReq.method).toBe("PATCH");
    expect(editReq.url).toMatch(
      new RegExp(
        `/webhooks/${TEST_IDS.bots.paperclip.appId}/${secretInteractionToken}/messages/(?:@original|%40original)$`
      )
    );
    expect(editReq.authorization).toBeNull();
    expect(editReq.body).toEqual({
      content: "Updated response without mentions",
      allowed_mentions: { parse: [] }
    });

    // 4. Error on PATCH /webhooks/{appId}/{token}/messages/@original MUST mask token as [REDACTED]
    //    AND HTTP 401 on auth:false interaction webhook edit MUST NOT trip Paperclip bot authFailed!
    nextPatchResponse = { status: 401, body: { message: "Invalid Webhook Token" } };
    let caught401: unknown;
    try {
      await client.editOriginalInteractionResponse(secretInteractionToken, {
        content: "Late edit after token expired"
      });
    } catch (err) {
      caught401 = err;
    }
    expect(caught401).toBeInstanceOf(DiscordApiError);
    expect((caught401 as DiscordApiError).kind).toBe("permanent");
    expect((caught401 as DiscordApiError).message).toContain(
      `/webhooks/${TEST_IDS.bots.paperclip.appId}/[REDACTED]/messages/`
    );
    expect((caught401 as DiscordApiError).message).not.toContain(secretInteractionToken);
    expect(client.getBotStatus("paperclip").authFailed).not.toBe(true);
    expect(client.getBotStatus("paperclip").state).not.toBe("attention");

    // 5. Transport/network error also masks /webhooks/{appId}/{token}/ as [REDACTED]
    nextPatchResponse = "network_error";
    let caughtNet: unknown;
    try {
      await client.editOriginalInteractionResponse(secretInteractionToken, {
        content: "Edit hitting transport error"
      });
    } catch (err) {
      caughtNet = err;
    }
    expect(caughtNet).toBeInstanceOf(DiscordApiError);
    expect((caughtNet as DiscordApiError).message).toContain("[REDACTED]");
    expect((caughtNet as DiscordApiError).message).not.toContain(secretInteractionToken);
  });

  // ============================================================================
  // R2-05: Durable Round-2 Discussion Dispatch Recovery on Real Temp SQLite
  // ============================================================================

  it("R2-05: when 2nd participant fails (actor succeeds, developer fails with 503), restart on real temp SQLite wakes ONLY developer and NEVER double-wakes actor", async () => {
    const dbPath = makeTempDbPath("pdt-r2-05-second-fail-");
    const clock = createVirtualClock("2026-12-25T12:00:00.000Z");
    const config = createTestConfig({ stateDbPath: dbPath, maxDiscussRounds: 2 });
    // Order participants explicitly as [actor (codex), developer (antigravity)]
    config.projects.demo!.allowedAgentIds = [actor.agentId, developer.agentId];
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

    const { issueId, threadId } = await createBoundTask(coord1, {
      interactionId: "ix-r2-05-second",
      mode: "discuss",
      request: "2nd participant failure recovery test"
    });

    const wakesBeforeRound2 = fakePaperclip.wakeupCalls.length;
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: actor.agentId,
      body: "[share] Round-1 finding from actor"
    });
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Round-1 finding from developer"
    });

    // Actor (1st) succeeds; Developer (2nd) fails with HTTP 503!
    const origWake = fakePaperclip.wakeAgent.bind(fakePaperclip);
    const wakeSpy = vi
      .spyOn(fakePaperclip, "wakeAgent")
      .mockImplementation(async (targetIssueId, agentId, opts) => {
        if (agentId === developer.agentId) {
          throw new Error("HTTP 503 temporary outage for developer");
        }
        return origWake(targetIssueId, agentId, opts);
      });

    await coord1.syncThread(threadId);
    await coord1.drainOutbox();

    expect(store1.getThreadBindingByThreadId(threadId)?.discussRound).toBe(2);
    const r2WakesBeforeRestart = fakePaperclip.wakeupCalls.slice(wakesBeforeRound2);
    expect(r2WakesBeforeRestart.filter((w) => w.agentId === actor.agentId)).toHaveLength(1);
    expect(r2WakesBeforeRestart.filter((w) => w.agentId === developer.agentId)).toHaveLength(0);

    const rowsBeforeRestart = store1.listDiscussRoundDispatchesForRound(threadId, 2);
    expect(rowsBeforeRestart.find((r) => r.participantAgentId === actor.agentId)?.status).toBe(
      "dispatched"
    );
    expect(rowsBeforeRestart.find((r) => r.participantAgentId === developer.agentId)?.status).toBe(
      "failed"
    );
    // Visible alert emitted to Discord thread for developer's failed dispatch!
    expect(
      discord
        .getChannelMessages(threadId)
        .some((m) => m.content.includes("第 2 轮交叉讨论派发提醒") && m.content.includes("唤醒失败"))
    ).toBe(true);

    // Close real SQLite & restart fresh coordinator on SAME DB file
    store1.close();
    wakeSpy.mockRestore();

    clock.advanceMs(5000);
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
    await coord2.syncAllThreads({ forceRescan: true });
    await coord2.syncAllThreads({ forceRescan: true });

    const r2WakesAfterRestart = fakePaperclip.wakeupCalls.slice(wakesBeforeRound2);
    expect(r2WakesAfterRestart.filter((w) => w.agentId === actor.agentId)).toHaveLength(1);
    expect(r2WakesAfterRestart.filter((w) => w.agentId === developer.agentId)).toHaveLength(1);

    const rowsAfterRestart = store2.listDiscussRoundDispatchesForRound(threadId, 2);
    expect(rowsAfterRestart.every((r) => r.status === "dispatched")).toBe(true);
  });

  it("R2-05: when BOTH participants fail on Round-2 dispatch, real temp SQLite restart recovers both (1 wakeup each)", async () => {
    const dbPath = makeTempDbPath("pdt-r2-05-both-fail-");
    const clock = createVirtualClock("2026-12-25T12:20:00.000Z");
    const config = createTestConfig({ stateDbPath: dbPath, maxDiscussRounds: 2 });
    config.projects.demo!.allowedAgentIds = [actor.agentId, developer.agentId];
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

    const { issueId, threadId } = await createBoundTask(coord1, {
      interactionId: "ix-r2-05-both",
      mode: "discuss",
      request: "Both participants fail Round-2 test"
    });

    const wakesBeforeRound2 = fakePaperclip.wakeupCalls.length;
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: actor.agentId,
      body: "[share] Round-1 analysis A"
    });
    fakePaperclip.addServerComment(issueId, {
      authorAgentId: developer.agentId,
      body: "[share] Round-1 analysis B"
    });

    const wakeSpy = vi
      .spyOn(fakePaperclip, "wakeAgent")
      .mockRejectedValue(new Error("HTTP 503 Paperclip unavailable for all participants"));

    await coord1.syncThread(threadId);
    expect(store1.getThreadBindingByThreadId(threadId)?.discussRound).toBe(2);
    expect(fakePaperclip.wakeupCalls.slice(wakesBeforeRound2)).toHaveLength(0);
    expect(
      store1
        .listDiscussRoundDispatchesForRound(threadId, 2)
        .every((r) => r.status === "failed")
    ).toBe(true);

    // Pause via /pause AND external rootIssue.status = "paused" while Round-2 dispatches are failed
    // -> MUST defer without permanently marking rows "skipped" and wake 0 agents until resumed!
    wakeSpy.mockRestore();

    const pauseRes = await coord1.handleInteraction({
      kind: "command",
      interactionId: "ix-r2-05-pause",
      interactionToken: "tok-r2-05-pause",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: { reason: "Pause during failed Round-2 dispatches" }
    });
    expect(pauseRes.ok).toBe(true);

    await coord1.recoverOnStartup();
    await coord1.syncAllThreads({ forceRescan: true });
    expect(fakePaperclip.wakeupCalls.slice(wakesBeforeRound2)).toHaveLength(0);
    expect(
      store1
        .listDiscussRoundDispatchesForRound(threadId, 2)
        .every((r) => r.status === "failed")
    ).toBe(true);

    // /resume clears binding pause, then external UI pause (rootIssue.status = "paused") also defers safely!
    const resumeRes = await coord1.handleInteraction({
      kind: "command",
      interactionId: "ix-r2-05-resume",
      interactionToken: "tok-r2-05-resume",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeRes.ok).toBe(true);

    const savedIssueStatus = fakePaperclip.issues.get(issueId)!.status;
    fakePaperclip.issues.get(issueId)!.status = "paused";
    await coord1.recoverOnStartup();
    await coord1.syncAllThreads({ forceRescan: true });
    expect(fakePaperclip.wakeupCalls.slice(wakesBeforeRound2)).toHaveLength(0);
    expect(
      store1
        .listDiscussRoundDispatchesForRound(threadId, 2)
        .every((r) => r.status === "failed")
    ).toBe(true);

    // Restore root issue status, close DB & reopen on SAME temp SQLite file -> recovers both cleanly (1 each)!
    fakePaperclip.issues.get(issueId)!.status = savedIssueStatus;
    store1.close();

    clock.advanceMs(5000);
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
    await coord2.syncAllThreads({ forceRescan: true });
    await coord2.syncAllThreads({ forceRescan: true });

    const r2Wakes = fakePaperclip.wakeupCalls.slice(wakesBeforeRound2);
    expect(r2Wakes.filter((w) => w.agentId === actor.agentId)).toHaveLength(1);
    expect(r2Wakes.filter((w) => w.agentId === developer.agentId)).toHaveLength(1);
    expect(
      store2
        .listDiscussRoundDispatchesForRound(threadId, 2)
        .every((r) => r.status === "dispatched")
    ).toBe(true);
  });

  it("R2-05: ambiguous timeout reconciliation detects already-posted Round-2 comment AND active heartbeat run without double-waking", async () => {
    // Sub-case A: Ambiguous timeout after 1st participant actually posted a Round-2 comment
    {
      const dbPath = makeTempDbPath("pdt-r2-05-ambig-comment-");
      const clock = createVirtualClock("2026-12-25T12:40:00.000Z");
      const config = createTestConfig({ stateDbPath: dbPath, maxDiscussRounds: 2 });
      config.projects.demo!.allowedAgentIds = [actor.agentId, developer.agentId];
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

      const { issueId, threadId } = await createBoundTask(coord1, {
        interactionId: "ix-r2-05-ambig-c",
        mode: "discuss"
      });

      const wakesBeforeRound2 = fakePaperclip.wakeupCalls.length;
      fakePaperclip.addServerComment(issueId, {
        authorAgentId: actor.agentId,
        body: "[share] Round-1 opinion from actor"
      });
      fakePaperclip.addServerComment(issueId, {
        authorAgentId: developer.agentId,
        body: "[share] Round-1 opinion from developer"
      });

      // Actor hits ambiguous timeout; Developer hits 503
      const wakeSpy = vi
        .spyOn(fakePaperclip, "wakeAgent")
        .mockImplementation(async (_targetIssueId, agentId) => {
          if (agentId === actor.agentId) {
            throw new Error("ETIMEDOUT ambiguous socket hang up after request sent");
          }
          throw new Error("HTTP 503 temporary failure");
        });

      await coord1.syncThread(threadId);
      expect(fakePaperclip.wakeupCalls.slice(wakesBeforeRound2)).toHaveLength(0);

      // Actor ACTUALLY ran and posted its Round-2 comment before recovery runs!
      clock.advanceMs(2000);
      fakePaperclip.addServerComment(issueId, {
        authorAgentId: actor.agentId,
        body: "[share] Round-2 follow-up from actor (landed despite timeout)"
      });

      store1.close();
      wakeSpy.mockRestore();

      clock.advanceMs(3000);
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

      // Actor MUST NOT be double-woken (0 wakeups during recovery!), while Developer IS woken once!
      const r2Wakes = fakePaperclip.wakeupCalls.slice(wakesBeforeRound2);
      expect(r2Wakes.filter((w) => w.agentId === actor.agentId)).toHaveLength(0);
      expect(r2Wakes.filter((w) => w.agentId === developer.agentId)).toHaveLength(1);

      const rows = store2.listDiscussRoundDispatchesForRound(threadId, 2);
      expect(rows.find((r) => r.participantAgentId === actor.agentId)?.status).toBe("completed");
      expect(rows.find((r) => r.participantAgentId === developer.agentId)?.status).toBe("dispatched");
      expect(
        store2
          .listAuditLogs({ limit: 50 })
          .some(
            (a) =>
              a.threadId === threadId &&
              a.action === "discuss_round_dispatch_reconciled" &&
              a.outcome === "completed_already_responded"
          )
      ).toBe(true);
    }

    // Sub-case B: Ambiguous failure with an active live heartbeat run (`status: "running"`)
    {
      const dbPath = makeTempDbPath("pdt-r2-05-ambig-run-");
      const clock = createVirtualClock("2026-12-25T13:00:00.000Z");
      const config = createTestConfig({ stateDbPath: dbPath, maxDiscussRounds: 2 });
      config.projects.demo!.allowedAgentIds = [actor.agentId, developer.agentId];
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

      const { issueId, threadId } = await createBoundTask(coord1, {
        interactionId: "ix-r2-05-ambig-r",
        mode: "discuss"
      });

      const wakesBeforeRound2 = fakePaperclip.wakeupCalls.length;
      fakePaperclip.addServerComment(issueId, {
        authorAgentId: actor.agentId,
        body: "[share] Round-1 point X"
      });
      fakePaperclip.addServerComment(issueId, {
        authorAgentId: developer.agentId,
        body: "[share] Round-1 point Y"
      });

      // Actor's wakeup actually started a real run on Paperclip before timing out; Developer succeeds normally
      const origWake = fakePaperclip.wakeAgent.bind(fakePaperclip);
      let actorActiveRunId: string | null = null;
      const wakeSpy = vi
        .spyOn(fakePaperclip, "wakeAgent")
        .mockImplementation(async (targetIssueId, agentId, opts) => {
          if (agentId === actor.agentId) {
            const receipt = await origWake(targetIssueId, agentId, opts);
            actorActiveRunId = receipt.runId;
            fakePaperclip.setHeartbeatRunStatus(actorActiveRunId!, "running");
            throw new Error("504 Gateway Timeout after Paperclip queued run");
          }
          return origWake(targetIssueId, agentId, opts);
        });

      await coord1.syncThread(threadId);
      expect(actorActiveRunId).toBeTruthy();

      // Persist the observed wakeupRunId on the failed dispatch row to simulate post-ack timeout before marking dispatched
      const actorRow = store1
        .listDiscussRoundDispatchesForRound(threadId, 2)
        .find((r) => r.participantAgentId === actor.agentId)!;
      store1.updateDiscussRoundDispatchResult(actorRow.id, {
        status: "failed",
        targetIssueId: issueId,
        wakeupRunId: actorActiveRunId,
        lastError: "504 Gateway Timeout",
        nowIso: clock.nowIso()
      });

      store1.close();
      wakeSpy.mockRestore();

      clock.advanceMs(3000);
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

      // Reconciliation saw live running heartbeat run -> marked dispatched WITHOUT double-waking actor!
      const r2Wakes = fakePaperclip.wakeupCalls.slice(wakesBeforeRound2);
      expect(r2Wakes.filter((w) => w.agentId === actor.agentId)).toHaveLength(1);
      expect(r2Wakes.filter((w) => w.agentId === developer.agentId)).toHaveLength(1);

      const rows = store2.listDiscussRoundDispatchesForRound(threadId, 2);
      expect(rows.find((r) => r.participantAgentId === actor.agentId)?.status).toBe("dispatched");
      expect(
        store2
          .listAuditLogs({ limit: 50 })
          .some(
            (a) =>
              a.threadId === threadId &&
              a.action === "discuss_round_dispatch_reconciled" &&
              a.outcome === "run_running"
          )
      ).toBe(true);
    }
  });
});
