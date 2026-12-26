import { afterEach, describe, expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";
import { redactText } from "../src/redaction.js";
import { StateStore } from "../src/store.js";
import type { DiscordMessage, PaperclipIssue } from "../src/types.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";

function makeHarness(options?: { useHttpPaperclip?: boolean }) {
  const clock = createVirtualClock("2026-12-25T10:00:00.000Z");
  const config = createTestConfig();
  const env = createTestEnv();
  const fakePaperclip = new FakePaperclipServer({ now: clock.now });
  const paperclip = options?.useHttpPaperclip
    ? new PaperclipHttpClient({
        baseUrl: config.paperclip.baseUrl,
        boardToken: TEST_IDS.boardToken,
        fetchImpl: fakePaperclip.createFetchHandler()
      })
    : fakePaperclip;
  const discord = new FakeDiscordPlatform({ config, now: clock.now });
  const store = new StateStore(":memory:");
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

describe("A01-A04: Sync isolation, Replay/Tombstone, Anti-Loop & Security", () => {
  const storesToClose: StateStore[] = [];

  afterEach(() => {
    while (storesToClose.length > 0) {
      storesToClose.pop()?.close();
    }
  });

  it("defers idle discussion scans only until the next rescan and never defers new activity", async () => {
    const { clock, config, fakePaperclip, coordinator, store } = makeHarness();
    storesToClose.push(store);
    config.reliability.idleDiscussionRescan = true;
    config.reliability.rescanEveryNTicks = 6;
    config.reliability.pollIntervalMs = 5000;
    const created = await coordinator.handleInteraction({
      kind: "command", interactionId: "idle-test", interactionToken: "tok",
      receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId, commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Idle thread" }
    });
    const thread = created.threadId!;
    expect(store.getThreadBindingByThreadId(thread)?.status).toBe("active");
    clock.advanceMs(3600001);
    const poll = vi.spyOn(fakePaperclip, "listChildIssues");
    await coordinator.syncAllThreads({ forceRescan: true });
    expect(poll).toHaveBeenCalledTimes(1);
    // Pending work stays live even without new comments. Use the old
    // timestamp so this exercises state, not the normal one-hour window.
    const old = store.getThreadBindingByThreadId(thread)!.updatedAt;
    for (const status of ["pending_verification", "awaiting_approval", "unstarted"] as const) {
      store.updateThreadBindingState(thread, {status}, old);
      expect(store.listPollBindings(clock.nowIso()).map(b => b.threadId)).toContain(thread);
    }
    store.updateThreadBindingState(thread, {status: "active"}, old);
    expect(store.listPollBindings(clock.nowIso())).toHaveLength(0);
    expect(store.listPollBindings("unknown")).toHaveLength(1);
    for (let i = 0; i < 4; i++) {
      clock.advanceMs(5000);
      await coordinator.syncAllThreads();
    }
    expect(poll).toHaveBeenCalledTimes(1);
    fakePaperclip.addServerComment(created.issueId!, {
      body: "[share] new activity", authorAgentId: TEST_IDS.bots.codex.agentId
    });
    clock.advanceMs(5000);
    await coordinator.syncAllThreads();
    expect(poll).toHaveBeenCalledTimes(2);
    await coordinator.syncAllThreads();
    expect(poll).toHaveBeenCalledTimes(3);
    clock.advanceMs(3600001);
    await coordinator.syncAllThreads();
    expect(poll).toHaveBeenCalledTimes(4);
    await coordinator.syncAllThreads({ forceRescan: true });
    expect(poll).toHaveBeenCalledTimes(5);
    config.reliability.idleDiscussionRescan = false;
    await coordinator.syncAllThreads();
    expect(poll).toHaveBeenCalledTimes(6);
  });

  it("polls auto-stopped legacy discussions immediately when a challenge opens", async () => {
    const { clock, config, coordinator, store } = makeHarness();
    storesToClose.push(store);
    config.reliability.idleDiscussionRescan = true;
    const created = await coordinator.handleInteraction({
      kind: "command", interactionId: "legacy-test", interactionToken: "tok",
      receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId, commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Idle thread" }
    });
    const thread = created.threadId!;
    const old = clock.nowIso();
    clock.advanceMs(3600001);
    await coordinator.syncAllThreads({ forceRescan: true });
    store.updateThreadBindingState(thread, {
      status: "awaiting_approval", discussRound: 2, discussLastEvidenceHash: "a".repeat(64),
      discussParticipants: ["one", "two"], discussRespondedInRound: ["one", "two"]
    }, old);
    expect(store.listPollBindings(clock.nowIso())).toHaveLength(0);
    store.createApprovalChallenge({
      nonce: "open", discordUserId: TEST_IDS.ownerDiscordUserId, paperclipUserId: "owner",
      issueId: created.issueId!, threadId: thread, stageId: "stage", stageAttemptId: "attempt",
      action: "approve", candidateSha: "c".repeat(40), expiresAt: new Date(clock.now().getTime() + 60000).toISOString()
    });
    expect(store.listPollBindings(clock.nowIso())).toHaveLength(1);
  });

  it("A01: isolates two interleaved tasks, rolls up valid subtasks, rejects invalid subtasks & unshared/internal comments, and splits long comments without attachments", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness();
    storesToClose.push(store);

    // Create two separate root tasks via /task
    const taskA = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a01-task-a",
      interactionToken: "tok-a",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Alpha architecture proposal" }
    });
    const taskB = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a01-task-b",
      interactionToken: "tok-b",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Beta caching investigation" }
    });

    expect(taskA.ok).toBe(true);
    expect(taskB.ok).toBe(true);
    expect(taskA.threadId).not.toBe(taskB.threadId);
    expect(taskA.issueId).not.toBe(taskB.issueId);

    // Interleave comments across Task A & Task B + unshared/internal comments that MUST be dropped
    fakePaperclip.addServerComment(taskA.issueId!, {
      body: "[share] Alpha proposal from Antigravity",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    fakePaperclip.addServerComment(taskB.issueId!, {
      body: "[share] Beta analysis from Codex",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    fakePaperclip.addServerComment(taskA.issueId!, {
      body: "Internal scratchpad without share prefix MUST NOT LEAK",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    fakePaperclip.addServerComment(taskA.issueId!, {
      body: "[share] Marked noSync true MUST NOT LEAK",
      authorAgentId: TEST_IDS.bots.codex.agentId,
      noSync: true
    });
    fakePaperclip.addServerComment(taskB.issueId!, {
      body: "[share] Marked internal true MUST NOT LEAK",
      authorAgentId: TEST_IDS.bots.antigravity.agentId,
      internal: true
    });
    fakePaperclip.addServerComment(taskA.issueId!, {
      body: "[share] Alpha counter-evidence from Codex",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    // Also verify visibility: "shared" works without [share] prefix
    fakePaperclip.addServerComment(taskB.issueId!, {
      body: "Beta follow-up shared via visibility field",
      authorAgentId: TEST_IDS.bots.antigravity.agentId,
      visibility: "shared"
    });

    // Long >2000 char comment on Task B to prove ordered plain-text chunking with zero attachments
    const longText = `[share] ${"LongBetaEvidenceSegment ".repeat(110)}`;
    fakePaperclip.addServerComment(taskB.issueId!, {
      body: longText,
      authorAgentId: TEST_IDS.bots.codex.agentId
    });

    // Valid subtask under Task A (same company, same project, valid ancestry)
    const validSubtask = fakePaperclip.createSubtask({
      rootIssueId: taskA.issueId!,
      title: "Subtask benchmark",
      assigneeAgentId: TEST_IDS.bots.codex.agentId
    });
    fakePaperclip.addServerComment(validSubtask.id, {
      body: "[share] Subtask benchmark completed: p99=14ms",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });

    // Invalid subtasks injected to test every security & graph boundary
    const crossCompanyChild: PaperclipIssue = {
      id: "sub-cross-company",
      identifier: "OTHER-1",
      companyId: TEST_IDS.otherCompanyId,
      projectId: TEST_IDS.projectId,
      parentId: taskA.issueId!,
      title: "Cross company leak",
      status: "in_progress",
      ancestors: [{ id: taskA.issueId!, companyId: TEST_IDS.otherCompanyId }]
    };
    const crossProjectChild: PaperclipIssue = {
      id: "sub-cross-project",
      identifier: "PAP-991",
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.otherProjectId,
      parentId: taskA.issueId!,
      title: "Cross project leak",
      status: "in_progress",
      ancestors: [{ id: taskA.issueId!, companyId: TEST_IDS.companyId, projectId: TEST_IDS.otherProjectId }]
    };
    const deepChild: PaperclipIssue = {
      id: "sub-too-deep",
      identifier: "PAP-992",
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.projectId,
      parentId: "mid-3",
      title: "Depth 4 subtask exceeding maxSubtaskDepth=3",
      status: "in_progress",
      ancestors: [
        { id: "mid-3", companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId },
        { id: "mid-2", companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId },
        { id: "mid-1", companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId },
        { id: taskA.issueId!, companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId }
      ]
    };
    const cyclicChild: PaperclipIssue = {
      id: "sub-cyclic",
      identifier: "PAP-993",
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.projectId,
      parentId: "cycle-mid",
      title: "Cyclic subtask",
      status: "in_progress",
      ancestors: [
        { id: "cycle-mid", companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId },
        { id: "sub-cyclic", companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId },
        { id: taskA.issueId!, companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId }
      ]
    };
    const unrelatedChild: PaperclipIssue = {
      id: "sub-unrelated",
      identifier: "PAP-994",
      companyId: TEST_IDS.companyId,
      projectId: TEST_IDS.projectId,
      parentId: taskB.issueId!,
      title: "Belongs to Task B not Task A",
      status: "in_progress",
      ancestors: [{ id: taskB.issueId!, companyId: TEST_IDS.companyId, projectId: TEST_IDS.projectId }]
    };

    for (const bad of [crossCompanyChild, crossProjectChild, deepChild, cyclicChild, unrelatedChild]) {
      fakePaperclip.injectRawChildFixture(taskA.issueId!, bad);
      fakePaperclip.addServerComment(bad.id, {
        body: `[share] FORBIDDEN_LEAK_${bad.id}`,
        authorAgentId: TEST_IDS.bots.codex.agentId
      });
    }

    await coordinator.syncAllThreads();
    await coordinator.drainOutbox();

    const msgsA = discord.getChannelMessages(taskA.threadId!);
    const msgsB = discord.getChannelMessages(taskB.threadId!);
    const allTextA = msgsA.map((m) => m.content).join("\n");
    const allTextB = msgsB.map((m) => m.content).join("\n");

    // Verify zero cross-thread contamination
    expect(allTextA).toContain("Alpha proposal from Antigravity");
    expect(allTextA).toContain("Alpha counter-evidence from Codex");
    expect(allTextA).not.toContain("Beta analysis");
    expect(allTextA).not.toContain("LongBetaEvidenceSegment");

    expect(allTextB).toContain("Beta analysis from Codex");
    expect(allTextB).toContain("Beta follow-up shared via visibility field");
    expect(allTextB).not.toContain("Alpha proposal");
    expect(allTextB).not.toContain("Subtask benchmark");

    // Verify unshared & internal comments NEVER leaked
    expect(allTextA).not.toContain("MUST NOT LEAK");
    expect(allTextB).not.toContain("MUST NOT LEAK");

    // Verify valid subtask rollup shows subtask identifier, parent identifier, and real Codex Bot User ID
    const subtaskMsg = msgsA.find((m) => m.content.includes("Subtask benchmark completed"));
    expect(subtaskMsg).toBeDefined();
    expect(subtaskMsg!.author.id).toBe(TEST_IDS.bots.codex.userId);
    expect(subtaskMsg!.content).toContain(validSubtask.identifier!);
    expect(subtaskMsg!.content).toContain("子任务");

    // Verify invalid subtasks rejected & audited
    for (const bad of [crossCompanyChild, crossProjectChild, deepChild, cyclicChild, unrelatedChild]) {
      expect(allTextA).not.toContain(`FORBIDDEN_LEAK_${bad.id}`);
    }
    const rejectAudits = store
      .listAuditLogs({ limit: 100 })
      .filter((a) => a.action === "subtask_rollup_rejected");
    expect(rejectAudits.map((a) => a.outcome).sort()).toEqual([
      "company_mismatch",
      "cycle_detected",
      "max_subtask_depth_exceeded",
      "not_descendant_of_root",
      "project_mismatch"
    ]);

    // Verify long message split into ordered chunks <=2000 chars with zero attachments
    const longChunks = msgsB.filter((m) => m.content.includes("LongBetaEvidenceSegment"));
    expect(longChunks.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < longChunks.length; i += 1) {
      expect(longChunks[i]!.content.length).toBeLessThanOrEqual(2000);
      expect(longChunks[i]!.content).toContain(`(${i + 1}/${longChunks.length})`);
      expect(longChunks[i]!.content).toMatch(/\[pdt:[0-9a-f]{12}\]/);
      expect(longChunks[i]!.author.id).toBe(TEST_IDS.bots.codex.userId);
    }

    discord.assertAllMutationsDisableMentionsAndAttachments();
  });

  it("A02: replays batches twice with out-of-order delivery, recovers deleted anchor cursor via rescan, and handles tombstone retractions & residual risk", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness();
    storesToClose.push(store);

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a02-task",
      interactionToken: "tok-a02",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Replay and tombstone verification" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    const c1 = fakePaperclip.addServerComment(issueId, {
      body: "[share] Event-1 chronological first",
      authorAgentId: TEST_IDS.bots.antigravity.agentId,
      createdAt: "2026-12-25T10:01:00.000Z"
    });
    const c2 = fakePaperclip.addServerComment(issueId, {
      body: "[share] Event-2 chronological second",
      authorAgentId: TEST_IDS.bots.codex.agentId,
      createdAt: "2026-12-25T10:02:00.000Z"
    });
    const c3 = fakePaperclip.addServerComment(issueId, {
      body: "[share] Event-3 will be retracted via delete fallback",
      authorAgentId: TEST_IDS.bots.codex.agentId,
      createdAt: "2026-12-25T10:03:00.000Z"
    });
    const c4 = fakePaperclip.addServerComment(issueId, {
      body: "[share] Event-4 will fail both edit and delete for residual risk",
      authorAgentId: TEST_IDS.bots.antigravity.agentId,
      createdAt: "2026-12-25T10:04:00.000Z"
    });

    // Scramble order on first poll to prove chronological normalization
    fakePaperclip.scrambleCommentsOrderOnce = true;
    await coordinator.syncThread(threadId);
    await coordinator.drainOutbox();

    // Replay the EXACT same batch twice via forced rescan
    await coordinator.syncThread(threadId, { forceRescan: true });
    await coordinator.syncThread(threadId, { forceRescan: true });
    await coordinator.drainOutbox();

    const agentMsgs = discord
      .getChannelMessages(threadId)
      .filter((m) => m.author.id !== TEST_IDS.bots.paperclip.userId);
    expect(agentMsgs).toHaveLength(4);
    expect(agentMsgs[0]!.content).toContain("Event-1 chronological first");
    expect(agentMsgs[1]!.content).toContain("Event-2 chronological second");
    expect(agentMsgs[2]!.content).toContain("Event-3");
    expect(agentMsgs[3]!.content).toContain("Event-4");

    // Simulate Paperclip v2026.1221.0 CTE missing-anchor quirk (#16):
    // cursor is at c4; mark c4 as missing anchor, then add late c5
    fakePaperclip.missingAnchorCommentIds.add(c4.id);
    const c5 = fakePaperclip.addServerComment(issueId, {
      body: "[share] Event-5 arrives while anchor cursor is missing",
      authorAgentId: TEST_IDS.bots.codex.agentId,
      createdAt: "2026-12-25T10:05:00.000Z"
    });

    // Incremental poll returns [] silently because anchor c4 is missing
    await coordinator.syncThread(threadId, { forceRescan: false });
    await coordinator.drainOutbox();
    expect(
      discord.getChannelMessages(threadId).some((m) => m.content.includes("Event-5"))
    ).toBe(false);

    // Recent-window rescan recovers c5 cleanly with zero duplication of c1..c4
    await coordinator.syncThread(threadId, { forceRescan: true });
    await coordinator.drainOutbox();
    const afterRecovery = discord
      .getChannelMessages(threadId)
      .filter((m) => m.author.id !== TEST_IDS.bots.paperclip.userId);
    expect(afterRecovery).toHaveLength(5);
    expect(afterRecovery[4]!.content).toContain("Event-5");
    expect(store.getIssueCursor(issueId)?.lastCommentId).toBe(c5.id);

    // Tombstone retraction paths:
    // 1) c1 -> edited cleanly on Discord (with allowed_mentions: { parse: [] })
    // 2) c3 -> edit fails -> falls back to deleteMessage
    // 3) c4 -> both edit and delete fail -> logs residual risk + Paperclip Bot alert
    const msgC3 = afterRecovery.find((m) => m.content.includes("Event-3"))!;
    const msgC4 = afterRecovery.find((m) => m.content.includes("Event-4"))!;
    discord.failEditForMessage(msgC3.id);
    discord.failEditForMessage(msgC4.id);
    discord.failDeleteForMessage(msgC4.id);

    fakePaperclip.deleteServerComment(issueId, c1.id);
    fakePaperclip.deleteServerComment(issueId, c3.id);
    fakePaperclip.deleteServerComment(issueId, c4.id);

    await coordinator.syncThread(threadId, { forceRescan: true });

    const finalMsgs = discord.getChannelMessages(threadId);
    // c1 edited to tombstone notice
    const msgC1Final = finalMsgs.find((m) => m.content.includes("已在 Paperclip 撤回"));
    expect(msgC1Final).toBeDefined();
    expect(msgC1Final!.content).not.toContain("Event-1 chronological first");

    // c3 deleted from Discord
    expect(finalMsgs.some((m) => m.id === msgC3.id)).toBe(false);

    // c4 logged residual risk + Paperclip Bot alert posted ONCE, receipt marked failed_residual_risk
    const residualAlertsBefore = finalMsgs.filter(
      (m) =>
        m.author.id === TEST_IDS.bots.paperclip.userId &&
        m.content.includes("无法回收 Discord 副本") &&
        m.content.includes(c4.id)
    );
    expect(residualAlertsBefore).toHaveLength(1);
    const residualAudit = store
      .listAuditLogs({ issueId, limit: 100 })
      .find((a) => a.action === "comment_retraction_residual_risk");
    expect(residualAudit).toBeDefined();
    const c4Outbox = store.listOutboxForThread(threadId).find((o) => o.commentId === c4.id)!;
    expect(c4Outbox.status).toBe("retracted");
    expect(store.getDeliveryReceipt(c4Outbox.id)?.retractionStatus).toBe("failed_residual_risk");

    // Re-running rescan is strictly idempotent (zero duplicate edits AND zero duplicate Paperclip alerts!)
    const editCallsBefore = discord.restCalls.filter((c) => c.operation === "editMessage").length;
    await coordinator.syncThread(threadId, { forceRescan: true });
    const editCallsAfter = discord.restCalls.filter((c) => c.operation === "editMessage").length;
    expect(editCallsAfter).toBe(editCallsBefore);
    const residualAlertsAfter = discord
      .getChannelMessages(threadId)
      .filter(
        (m) =>
          m.author.id === TEST_IDS.bots.paperclip.userId &&
          m.content.includes("无法回收 Discord 副本") &&
          m.content.includes(c4.id)
      );
    expect(residualAlertsAfter).toHaveLength(1);

    // Also verify pending-before-send tombstone retraction cancels outbox item without ever posting!
    const c6Pending = fakePaperclip.addServerComment(issueId, {
      body: "[share] Event-6 retracted while still pending",
      authorAgentId: TEST_IDS.bots.antigravity.agentId,
      createdAt: "2026-12-25T10:06:00.000Z"
    });
    await coordinator.syncThread(threadId);
    // Retract BEFORE drainOutbox runs!
    fakePaperclip.deleteServerComment(issueId, c6Pending.id);
    await coordinator.syncThread(threadId, { forceRescan: true });
    await coordinator.drainOutbox();
    expect(
      discord.getChannelMessages(threadId).some((m) => m.content.includes("Event-6 retracted"))
    ).toBe(false);

    discord.assertAllMutationsDisableMentionsAndAttachments();
  });

  it("A03: records exactly 1 human follow-up (recovering from 409 stale_reply_cursor) and drops bot/webhook/system quotes with zero loops", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness({ useHttpPaperclip: true });
    storesToClose.push(store);

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a03-task",
      interactionToken: "tok-a03",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Thread follow-up loop prevention" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // Seed an agent comment that we have NOT synced yet so our local cursor is stale ("none")!
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Existing agent comment making local cursor stale",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });

    const issueCountBefore = fakePaperclip.issues.size;
    const humanMsg: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: threadId,
      guildId: TEST_IDS.guildId,
      content: "Please also measure cold-start latency.",
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      timestamp: "2026-12-25T10:05:00.000Z"
    };

    const humanRes = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: humanMsg
    });

    expect(humanRes.action).toBe("thread_reply_recorded");
    // Verify 409 stale_reply_cursor actually occurred and was transparently refreshed & retried!
    expect(fakePaperclip.postCommentCalls.some((c) => c.outcome === "stale_409")).toBe(true);
    expect(fakePaperclip.postCommentCalls.filter((c) => c.outcome === "created")).toHaveLength(1);

    // Now simulate Codex Bot, Antigravity Bot, Paperclip Bot, a Webhook, and a System message quoting humanMsg
    const nonHumanMessages: DiscordMessage[] = [
      {
        id: discord.nextSnowflake(),
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.antigravity.userId}> bot quoting human`,
        author: { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        mentions: [{ id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }],
        referencedMessage: { id: humanMsg.id, author: humanMsg.author },
        timestamp: "2026-12-25T10:05:05.000Z"
      },
      {
        id: discord.nextSnowflake(),
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.codex.userId}> webhook quoting human`,
        author: { id: "999999999999999999", username: "FakeWebhook", bot: false },
        webhookId: TEST_IDS.webhookId,
        mentions: [{ id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }],
        referencedMessage: { id: humanMsg.id, author: humanMsg.author },
        timestamp: "2026-12-25T10:05:06.000Z"
      },
      {
        id: discord.nextSnowflake(),
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: "System pin event",
        author: { id: "888888888888888888", username: "System", system: true },
        timestamp: "2026-12-25T10:05:07.000Z"
      },
      {
        // Even if author.bot flag is falsely omitted on a registered bot user ID, it must still be dropped!
        id: discord.nextSnowflake(),
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.codex.userId}> peer bot echo without bot flag`,
        author: { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity" },
        timestamp: "2026-12-25T10:05:08.000Z"
      }
    ];

    const wakeCountBefore = fakePaperclip.wakeupCalls.length;
    for (const m of nonHumanMessages) {
      const r = await coordinator.handleInboundMessage({
        receivedByBot: "paperclip",
        receiverHasMessageContentIntent: true,
        message: m
      });
      expect(r.action).toBe("ignored");
      expect(r.reason).toBe("non_human_or_bot_echo");
    }

    // Assertions: EXACTLY 1 human comment appended, ZERO new tasks, ZERO bot-triggered wakeups
    const humanComments = (fakePaperclip.commentsByIssue.get(issueId) ?? []).filter(
      (c) => c.kvLabels?.pdt_source === "discord_human"
    );
    expect(humanComments).toHaveLength(1);
    expect(humanComments[0]!.body).toContain("Please also measure cold-start latency.");
    expect(fakePaperclip.issues.size).toBe(issueCountBefore);
    expect(fakePaperclip.wakeupCalls.length).toBe(wakeCountBefore);

    // Syncing thread must NOT echo our own human comment back to Discord
    await coordinator.syncThread(threadId, { forceRescan: true });
    await coordinator.drainOutbox();
    const threadMsgs = discord.getChannelMessages(threadId);
    expect(
      threadMsgs.some((m) => m.content.includes("Please also measure cold-start latency."))
    ).toBe(false);

    // Also verify direct (non-HTTP) TeamCoordinator stale_reply_cursor refresh-and-retry!
    const direct = makeHarness({ useHttpPaperclip: false });
    storesToClose.push(direct.store);
    const dTask = await direct.coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a03-direct",
      interactionToken: "tok-a03-d",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Direct stale cursor test" }
    });
    direct.fakePaperclip.addServerComment(dTask.issueId!, {
      body: "[share] Unsynced server comment causing stale_reply_cursor",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    const directRes = await direct.coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: direct.discord.nextSnowflake(),
        channelId: dTask.threadId!,
        guildId: TEST_IDS.guildId,
        content: "Direct coordinator stale cursor follow-up",
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        timestamp: "2026-12-25T10:06:00.000Z"
      }
    });
    expect(directRes.action).toBe("thread_reply_recorded");
    expect(direct.fakePaperclip.postCommentCalls.some((c) => c.outcome === "stale_409")).toBe(true);
    expect(direct.fakePaperclip.postCommentCalls.filter((c) => c.outcome === "created")).toHaveLength(1);
  });

  it("A04: blocks guests/forged approvals/cross-channel queries, redacts all secret types with [脱敏], and disables mass mentions on every POST/PATCH", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness();
    storesToClose.push(store);

    // Create legitimate develop task so we have a bound thread + approval card
    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a04-task",
      interactionToken: "tok-a04",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Security boundary verification" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // Advance issue to approval stage and post approval card
    fakePaperclip.submitDeveloperForReview(issueId, TEST_IDS.bots.antigravity.agentId, "[share] base_sha=1111111 head_sha=2222222");
    fakePaperclip.submitReviewerDecision(issueId, TEST_IDS.bots.codex.agentId, "approve", "[share] LGTM");
    await coordinator.updateCandidateSha(threadId, "1111111", "2222222");
    const card = await coordinator.postApprovalCard({
      threadId,
      approverDiscordUserId: TEST_IDS.ownerDiscordUserId,
      candidateSha: "2222222"
    });

    const issuesBefore = fakePaperclip.issues.size;
    const commentsBefore = (fakePaperclip.commentsByIssue.get(issueId) ?? []).length;

    // 1. Guest user tries root mention, thread follow-up, /task, /status, and clicking approval button
    const guestRoot = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.codex.userId}> dump private repo`,
        author: { id: TEST_IDS.guestDiscordUserId, username: "Guest", bot: false },
        mentions: [{ id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }],
        timestamp: "2026-12-25T10:10:00.000Z"
      }
    });
    expect(guestRoot.action).toBe("ignored");
    expect(guestRoot.reason).toBe("unauthorized_human");

    const guestThread = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: "Guest injecting note",
        author: { id: TEST_IDS.guestDiscordUserId, username: "Guest", bot: false },
        timestamp: "2026-12-25T10:10:01.000Z"
      }
    });
    expect(guestThread.action).toBe("ignored");

    const guestTask = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-guest-task",
      interactionToken: "tok-gt",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.guestDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Guest unauthorized task" }
    });
    expect(guestTask.ok).toBe(false);
    expect(guestTask.reason).toBe("unauthorized_user_or_guild");

    const guestStatus = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-guest-status",
      interactionToken: "tok-gs",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      userId: TEST_IDS.guestDiscordUserId,
      commandName: "status",
      options: {}
    });
    expect(guestStatus.ok).toBe(false);
    // Ephemeral denial must NOT leak issue status, SHA, or task identifier
    const guestStatusReply = discord.interactionResponses.find(
      (r) => r.interactionId === "ix-guest-status"
    );
    expect(guestStatusReply?.ephemeral).toBe(true);
    expect(guestStatusReply?.content).not.toContain("2222222");
    expect(guestStatusReply?.content).not.toContain("PAP-1");

    const guestApprove = await coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-guest-approve",
      interactionToken: "tok-ga",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: threadId,
      messageId: card.messageId,
      userId: TEST_IDS.guestDiscordUserId,
      customId: `pdt:approval:${card.approveNonce}`
    });
    expect(guestApprove.ok).toBe(false);

    // 2. Cross-channel & cross-guild messages rejected
    const crossChannel = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.otherChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.codex.userId}> query from other channel`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }],
        timestamp: "2026-12-25T10:10:02.000Z"
      }
    });
    expect(crossChannel.action).toBe("ignored");
    expect(crossChannel.reason).toBe("unauthorized_channel");

    const crossGuild = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.otherGuildId,
        content: `<@${TEST_IDS.bots.codex.userId}> query from other guild`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }],
        timestamp: "2026-12-25T10:10:03.000Z"
      }
    });
    expect(crossGuild.action).toBe("ignored");
    expect(crossGuild.reason).toBe("unauthorized_guild");

    // Verify zero mutation occurred from any guest or cross-channel attempt
    expect(fakePaperclip.issues.size).toBe(issuesBefore);
    expect((fakePaperclip.commentsByIssue.get(issueId) ?? []).length).toBe(commentsBefore);
    expect(store.getApprovalChallenge(card.approveNonce)?.consumedAt).toBeNull();

    // 3. Secret redaction & mass mention neutralization on outbound agent comment
    const fakeApiKey = "sk-proj-fakeSecretKey1234567890abcd";
    const fakeDiscordTok = ["M".repeat(26), "X".repeat(6), "Z".repeat(32)].join(".");
    const fakePcpKey = "pcp_board_FakeSecretBoardKey987654";
    const fakePem = ['-----BEGIN PRIVATE KEY-----', "fixture", "-----END PRIVATE KEY-----"].join("\n");
    const fakeQueryUrl = "https://example.invalid/cb?token=superSecretQueryToken99&ok=1";

    fakePaperclip.addServerComment(issueId, {
      body: [
        "[share] Diagnostics output @everyone @here <@&6000000000000000001>",
        `api=${fakeApiKey}`,
        `bot=${fakeDiscordTok}`,
        `pcp=${fakePcpKey}`,
        `url=${fakeQueryUrl}`,
        fakePem
      ].join("\n"),
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });

    await coordinator.syncThread(threadId, { forceRescan: true });
    await coordinator.drainOutbox();

    const diagMsg = discord
      .getChannelMessages(threadId)
      .find((m) => m.content.includes("Diagnostics output"));
    expect(diagMsg).toBeDefined();
    // Must be labeled [脱敏] (not [原文])
    expect(diagMsg!.content).toContain("[脱敏]");
    expect(diagMsg!.content).not.toContain("[原文]");
    // None of the raw secrets may appear
    expect(diagMsg!.content).not.toContain(fakeApiKey);
    expect(diagMsg!.content).not.toContain(fakeDiscordTok);
    expect(diagMsg!.content).not.toContain(fakePcpKey);
    expect(diagMsg!.content).not.toContain("MIIEvFAKEKEYDATA12345");
    expect(diagMsg!.content).not.toContain("superSecretQueryToken99");
    // Mass mentions neutralized with zero-width space
    expect(diagMsg!.content).toContain("@\u200beveryone");
    expect(diagMsg!.content).toContain("@\u200bhere");
    expect(diagMsg!.content).toContain("<@\u200b&6000000000000000001>");

    // Also unit-check clean text gets [原文] while system gets [系统摘要]
    expect(redactText("Clean engineering summary").sourceTag).toBe("[原文]");
    expect(redactText("System note", { isSystemSummary: true }).sourceTag).toBe("[系统摘要]");

    // Every single POST, PATCH, and interaction callback MUST enforce allowed_mentions: { parse: [] }
    discord.assertAllMutationsDisableMentionsAndAttachments();
  });
});
