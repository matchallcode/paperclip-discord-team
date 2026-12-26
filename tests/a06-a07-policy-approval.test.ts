import { afterEach, describe, expect, it } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";

describe("A06 & A07: Execution Policy, Workflows, Tree-Holds & Human Acceptance Gate", () => {
  const storesToClose: StateStore[] = [];

  afterEach(() => {
    while (storesToClose.length > 0) {
      storesToClose.pop()?.close();
    }
  });

  function makeHarness(opts?: {
    envOverrides?: Record<string, string | undefined>;
    approvalTtlSeconds?: number;
    maxDiscussRounds?: number;
  }) {
    const clock = createVirtualClock("2026-12-25T13:00:00.000Z");
    const config = createTestConfig({
      approvalTtlSeconds: opts?.approvalTtlSeconds ?? 900,
      maxDiscussRounds: opts?.maxDiscussRounds ?? 2
    });
    const env = createTestEnv(opts?.envOverrides);
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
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
    return { clock, config, env, fakePaperclip, discord, store, coordinator };
  }

  it("A06: /task develop creates unstarted backlog, verifies executionPolicy & human owner, promotes atomically, bounces 2 review rounds & escalates on 3rd rejection", async () => {
    const { fakePaperclip, discord, coordinator } = makeHarness();

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a06-dev",
      interactionToken: "tok-a06-dev",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: {
        project: "demo",
        mode: "develop",
        request: "Implement bounded outbox retry backoff"
      }
    });

    expect(created.ok).toBe(true);
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // Verify created as unstarted backlog FIRST, then promoted with expectedStatusVersion
    expect(fakePaperclip.createIssueCalls[0]!.status).toBe("backlog");
    expect(fakePaperclip.createIssueCalls[0]!.executionPolicy?.maxReviewRounds).toBe(3);
    expect(fakePaperclip.createIssueCalls[0]!.executionPolicy?.commentRequired).toBe(true);
    expect(fakePaperclip.promoteCalls).toHaveLength(1);
    expect(fakePaperclip.promoteCalls[0]!.expectedStatusVersion).toBe(1);
    expect(fakePaperclip.promoteCalls[0]!.targetStatus).toBe("todo");

    // Round 1: Antigravity submits -> Codex requests changes (count = 1 -> bounces to dev)
    fakePaperclip.submitDeveloperForReview(
      issueId,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Handoff R1 base_sha=aaaa111 head_sha=bbbb111 tests passed"
    );
    const afterR1 = fakePaperclip.submitReviewerDecision(
      issueId,
      TEST_IDS.bots.codex.agentId,
      "request_changes",
      "[share] Review R1 rejected: missing jitter cap"
    );
    expect(afterR1.status).toBe("in_progress");
    expect(afterR1.assigneeAgentId).toBe(TEST_IDS.bots.antigravity.agentId);
    expect(afterR1.executionState?.changesRequestedCount).toBe(1);
    expect(afterR1.executionState?.escalatedToUserId).toBeNull();

    // Round 2: Antigravity reworks -> Codex requests changes (count = 2 -> bounces to dev)
    fakePaperclip.submitDeveloperForReview(
      issueId,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Handoff R2 base_sha=aaaa111 head_sha=bbbb222 added cap"
    );
    const afterR2 = fakePaperclip.submitReviewerDecision(
      issueId,
      TEST_IDS.bots.codex.agentId,
      "request_changes",
      "[share] Review R2 rejected: edge case on zero Retry-After"
    );
    expect(afterR2.status).toBe("in_progress");
    expect(afterR2.executionState?.changesRequestedCount).toBe(2);
    expect(afterR2.executionState?.escalatedToUserId).toBeNull();

    // Round 3: Antigravity reworks -> Codex 3rd consecutive rejection (count = 3 -> stays in_review & escalates to human!)
    fakePaperclip.submitDeveloperForReview(
      issueId,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Handoff R3 base_sha=aaaa111 head_sha=bbbb333 handled zero"
    );
    const afterR3 = fakePaperclip.submitReviewerDecision(
      issueId,
      TEST_IDS.bots.codex.agentId,
      "request_changes",
      "[share] Review R3 rejected: still fails concurrency test"
    );
    expect(afterR3.status).toBe("in_review");
    expect(afterR3.assigneeAgentId).toBeNull();
    expect(afterR3.executionState?.changesRequestedCount).toBe(3);
    expect(afterR3.executionState?.escalatedToUserId).toBe(TEST_IDS.ownerPaperclipUserId);

    // Sync to Discord and verify rework + review opinions + single escalation notice are all visible
    await coordinator.syncThread(threadId);
    await coordinator.drainOutbox();

    const msgs = discord.getChannelMessages(threadId);
    const text = msgs.map((m) => m.content).join("\n");
    expect(text).toContain("Review R1 rejected");
    expect(text).toContain("Review R2 rejected");
    expect(text).toContain("Review R3 rejected");
    expect(text).toContain("Handoff R3");

    const escalationMsgs = msgs.filter(
      (m) =>
        m.author.id === TEST_IDS.bots.paperclip.userId &&
        m.content.includes("达到最大返工上限") &&
        m.content.includes(TEST_IDS.ownerPaperclipUserId)
    );
    expect(escalationMsgs).toHaveLength(1);

    // Re-syncing must NOT duplicate escalation notice
    await coordinator.syncThread(threadId, { forceRescan: true });
    await coordinator.drainOutbox();
    expect(
      discord
        .getChannelMessages(threadId)
        .filter((m) => m.content.includes("达到最大返工上限"))
    ).toHaveLength(1);
  });

  it("A06 guards: keeps develop issue unstarted (backlog) and alerts human when executionPolicy is missing, maxReviewRounds != 3, or human owner is null", async () => {
    // 1. Missing executionPolicy
    {
      const { fakePaperclip, discord, coordinator } = makeHarness();
      fakePaperclip.stripExecutionPolicyOnCreate = true;
      const res = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-a06-nopol",
        interactionToken: "tok-np",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "Missing policy test" }
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("policy_verification_failed_kept_unstarted");
      expect(fakePaperclip.promoteCalls).toHaveLength(0);
      expect((await fakePaperclip.getIssue(res.issueId!)).status).toBe("backlog");
      expect(
        discord.getChannelMessages(res.threadId!).some((m) => m.content.includes("保持未启动"))
      ).toBe(true);
    }

    // 2. Null human owner (responsibleUserId & createdByUserId both null — would break upstream 3rd-rejection escalation!)
    {
      const { fakePaperclip, discord, coordinator } = makeHarness();
      fakePaperclip.nullifyHumanOwnerOnCreate = true;
      const res = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-a06-noowner",
        interactionToken: "tok-no",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "Null owner test" }
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("policy_verification_failed_kept_unstarted");
      expect(fakePaperclip.promoteCalls).toHaveLength(0);
      expect((await fakePaperclip.getIssue(res.issueId!)).status).toBe("backlog");
      expect(
        discord
          .getChannelMessages(res.threadId!)
          .some((m) => m.content.includes("responsibleUserId and createdByUserId are null"))
      ).toBe(true);

      // Prove WHY this pre-promote guard matters: on stock Paperclip v2026.1221.0,
      // if an issue with null human owner were promoted, the 3rd rejection would silently bounce back to dev instead of escalating!
      await fakePaperclip.promoteIssue(res.issueId!, 1, "todo");
      for (let r = 1; r <= 3; r += 1) {
        fakePaperclip.submitDeveloperForReview(
          res.issueId!,
          TEST_IDS.bots.antigravity.agentId,
          `[share] Null-owner dev R${r}`
        );
        const rev = fakePaperclip.submitReviewerDecision(
          res.issueId!,
          TEST_IDS.bots.codex.agentId,
          "request_changes",
          `[share] Null-owner reject R${r}`
        );
        if (r === 3) {
          expect(rev.executionState?.escalatedToUserId).toBeNull();
          expect(rev.status).toBe("in_progress");
        }
      }
    }

    // 2b. Verify expectedStatusVersion 409 conflict on promoteIssue
    {
      const { fakePaperclip } = makeHarness();
      const created = await fakePaperclip.createIssue({
        companyId: TEST_IDS.companyId,
        projectId: TEST_IDS.projectId,
        title: "Version conflict test",
        description: "Test 409",
        status: "backlog",
        idempotencyKey: "ver-conflict-1"
      });
      await expect(fakePaperclip.promoteIssue(created.issue.id, 999, "todo")).rejects.toThrow(
        /Expected statusVersion 999/
      );
    }

    // 3. Wrong maxReviewRounds
    {
      const { fakePaperclip, coordinator } = makeHarness();
      fakePaperclip.overridePolicyMaxReviewRounds = 2;
      const res = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-a06-rounds",
        interactionToken: "tok-rd",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "Wrong rounds test" }
      });
      expect(res.ok).toBe(false);
      expect(fakePaperclip.promoteCalls).toHaveLength(0);
    }
  });

  it("A06 workflows & controls: discuss 2-round cap & no-new-evidence stop, review mode, /pause & /resume 409 blocker, /note, /status (no fake %), and alias injection rejection", async () => {
    const { fakePaperclip, discord, store, coordinator } = makeHarness({ maxDiscussRounds: 2 });

    // 1. Reject path/URL/command injection in project alias & forbidden override option keys
    for (const badAlias of ["/etc/passwd", "../demo", "https://evil.invalid/repo", "demo;rm -rf /", "unknown"]) {
      const rej = await coordinator.handleInteraction({
        kind: "command",
        interactionId: `ix-bad-alias-${badAlias}`,
        interactionToken: "tok-bad",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: badAlias, mode: "discuss", request: "Test" }
      });
      expect(rej.ok).toBe(false);
      expect(rej.reason).toBe("invalid_project_alias");
    }

    const forbiddenOpt = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-bad-opt",
      interactionToken: "tok-opt",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: {
        project: "demo",
        mode: "discuss",
        request: "Test",
        repoPath: "/etc/shadow"
      }
    });
    expect(forbiddenOpt.ok).toBe(false);
    expect(forbiddenOpt.reason).toBe("forbidden_override_options");

    // 2. Discuss mode: runs 2 rounds then halts & lists divergence
    const disc = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-discuss-2r",
      interactionToken: "tok-d2",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Compare SQLite WAL vs JSON log" }
    });
    expect(disc.ok).toBe(true);
    const discIssueId = disc.issueId!;
    const discThreadId = disc.threadId!;

    // Round 1 responses from both participants -> triggers Round 2 via Paperclip dispatch
    const wakesAfterR1Init = fakePaperclip.wakeupCalls.length;
    fakePaperclip.addServerComment(discIssueId, {
      body: "[share] Antigravity R1: SQLite WAL gives atomic transactions",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    fakePaperclip.addServerComment(discIssueId, {
      body: "[share] Codex R1: Counter-point on WAL checkpoint sizing",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    await coordinator.syncThread(discThreadId);
    await coordinator.drainOutbox();

    expect(store.getThreadBindingByThreadId(discThreadId)?.discussRound).toBe(2);
    expect(fakePaperclip.wakeupCalls.length).toBe(wakesAfterR1Init + 2);

    // Round 2 responses -> hits maxDiscussRounds=2 -> stops and posts convergence card
    const wakesBeforeR2End = fakePaperclip.wakeupCalls.length;
    fakePaperclip.addServerComment(discIssueId, {
      body: "[share] Antigravity R2: Added busy_timeout=5000 evidence",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    fakePaperclip.addServerComment(discIssueId, {
      body: "[share] Codex R2: Agreed on WAL with explicit size cap",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    await coordinator.syncThread(discThreadId);
    await coordinator.drainOutbox();

    expect(store.getThreadBindingByThreadId(discThreadId)?.status).toBe("awaiting_approval");
    expect(fakePaperclip.wakeupCalls.length).toBe(wakesBeforeR2End); // No round 3!
    expect(
      discord.getChannelMessages(discThreadId).some((m) => m.content.includes("讨论已收敛停止"))
    ).toBe(true);

    // 2b. Discuss mode early-stop on no new evidence
    const discRepeat = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-discuss-repeat",
      interactionToken: "tok-dr",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Early convergence check" }
    });
    fakePaperclip.addServerComment(discRepeat.issueId!, {
      body: "[share] Identical conclusion with no new evidence",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    fakePaperclip.addServerComment(discRepeat.issueId!, {
      body: "[share] Identical conclusion with no new evidence",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    await coordinator.syncThread(discRepeat.threadId!);
    await coordinator.drainOutbox();
    expect(
      discord.getChannelMessages(discRepeat.threadId!).some((m) => m.content.includes("未出现新增证据"))
    ).toBe(true);

    // 3. Review mode with candidate SHA + /note + /status + /pause + /resume (uncertain run 409 blocker)
    const badShaReview = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-rev-badsha",
      interactionToken: "tok-bs",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: {
        project: "demo",
        mode: "review",
        request: "Review PR",
        head_sha: "not-a-git-sha!"
      }
    });
    expect(badShaReview.ok).toBe(false);
    expect(badShaReview.reason).toBe("invalid_sha");

    const rev = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-rev-ok",
      interactionToken: "tok-rv",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: {
        project: "demo",
        mode: "review",
        request: "Audit auth middleware diff",
        base_sha: "1111aaa",
        head_sha: "2222bbb"
      }
    });
    expect(rev.ok).toBe(true);
    const revIssueId = rev.issueId!;
    const revThreadId = rev.threadId!;

    // /note writes human follow-up without creating new task
    const issueCountBeforeNote = fakePaperclip.issues.size;
    const noteRes = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-note-1",
      interactionToken: "tok-note",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: revThreadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "note",
      options: { content: "Focus on token verification path" }
    });
    expect(noteRes.ok).toBe(true);
    expect(fakePaperclip.issues.size).toBe(issueCountBeforeNote);

    // /status reports real fields & NO fake completion percentages
    fakePaperclip.setRunnerHealth(revIssueId, { codex: { status: "healthy" } });
    const statusRes = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-status-1",
      interactionToken: "tok-st",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: revThreadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "status",
      options: {}
    });
    expect(statusRes.ok).toBe(true);
    const statusReply = discord.interactionResponses.find((r) => r.interactionId === "ix-status-1")!;
    expect(statusReply.content).toContain("1111aaa");
    expect(statusReply.content).toContain("2222bbb");
    expect(statusReply.content).toContain("Runner 健康：codex:healthy");
    expect(statusReply.content).not.toMatch(/\d+%/); // zero fabricated percentages!

    // /pause with requested + confirmed + unknown runs
    fakePaperclip.configurePauseRuns(revIssueId, {
      runs: [
        { runId: "run-req-1", status: "requested" },
        { runId: "run-conf-1", status: "confirmed" },
        { runId: "run-unk-1", status: "unknown" }
      ],
      uncertainRunIds: ["run-unk-1"]
    });
    const pauseRes = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-pause-1",
      interactionToken: "tok-p1",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: revThreadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "pause",
      options: { reason: "Investigating flaky test" }
    });
    expect(pauseRes.ok).toBe(true);
    const pauseReply = discord.interactionResponses.find((r) => r.interactionId === "ix-pause-1")!;
    expect(pauseReply.content).toContain("run-req-1");
    expect(pauseReply.content).toContain("run-conf-1");
    expect(pauseReply.content).toContain("run-unk-1");

    // While paused, read-only outbound comment sync STILL works!
    fakePaperclip.addServerComment(revIssueId, {
      body: "[share] Read-only sync continues while paused",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    await coordinator.syncThread(revThreadId);
    await coordinator.drainOutbox();
    expect(
      discord
        .getChannelMessages(revThreadId)
        .some((m) => m.content.includes("Read-only sync continues while paused"))
    ).toBe(true);

    // /resume while run-unk-1 is uncertain -> blocked with manual confirm-run-stopped guidance!
    const resumeBlocked = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-resume-blocked",
      interactionToken: "tok-rb",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: revThreadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeBlocked.ok).toBe(false);
    expect(resumeBlocked.reason).toBe("blocked_by_uncertain_run");
    const resumeBlockedReply = discord.interactionResponses.find(
      (r) => r.interactionId === "ix-resume-blocked"
    )!;
    expect(resumeBlockedReply.content).toContain("confirm-run-stopped");

    // Confirm unknown run stopped -> /resume succeeds!
    fakePaperclip.confirmRunStopped(revIssueId, "run-unk-1");
    const resumeOk = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-resume-ok",
      interactionToken: "tok-ro",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: revThreadId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "resume",
      options: {}
    });
    expect(resumeOk.ok).toBe(true);
    expect(store.getThreadBindingByThreadId(revThreadId)?.status).toBe("active");
  });

  it("A07: fails closed on expiry, duplicate click, wrong user, non-Paperclip bot, and candidate SHA change; degrades safely without admin impersonation by default, and executes strictly under personal human token when configured", async () => {
    // --- Scenario A: Default no-impersonation mode (no PAPERCLIP_HUMAN_OWNER_TOKEN) ---
    {
      const { clock, fakePaperclip, discord, store, coordinator } = makeHarness({
        approvalTtlSeconds: 120
      });

      const created = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-a07-dev-1",
        interactionToken: "tok-d1",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "A07 no-impersonation check" }
      });
      const issueId = created.issueId!;
      const threadId = created.threadId!;

      fakePaperclip.submitDeveloperForReview(
        issueId,
        TEST_IDS.bots.antigravity.agentId,
        "[share] base_sha=1111111 head_sha=aaaa111"
      );
      fakePaperclip.submitReviewerDecision(
        issueId,
        TEST_IDS.bots.codex.agentId,
        "approve",
        "[share] Code review passed"
      );
      await coordinator.updateCandidateSha(threadId, "1111111", "aaaa111");

      // 1) Candidate SHA changes after approval card issued -> old card MUST fail closed!
      const card1 = await coordinator.postApprovalCard({
        threadId,
        approverDiscordUserId: TEST_IDS.ownerDiscordUserId,
        candidateSha: "aaaa111"
      });
      await coordinator.updateCandidateSha(threadId, "1111111", "bbbb222");

      const staleShaRes = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-stale-sha",
        interactionToken: "tok-ss",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card1.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card1.approveNonce}`
      });
      expect(staleShaRes.ok).toBe(false);
      expect(staleShaRes.reason).toBe("sha_mismatch");
      expect(fakePaperclip.humanDecisions).toHaveLength(0);

      // 2) TTL expiry -> MUST fail closed!
      const card2 = await coordinator.postApprovalCard({
        threadId,
        approverDiscordUserId: TEST_IDS.ownerDiscordUserId,
        candidateSha: "bbbb222"
      });
      clock.advanceMs(121_000);
      const expiredRes = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-expired",
        interactionToken: "tok-exp",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card2.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card2.approveNonce}`
      });
      expect(expiredRes.ok).toBe(false);
      expect(expiredRes.reason).toBe("expired");

      // 3) Non-Paperclip Bot receiving approval click -> MUST fail closed!
      const card3 = await coordinator.postApprovalCard({
        threadId,
        approverDiscordUserId: TEST_IDS.ownerDiscordUserId,
        candidateSha: "bbbb222"
      });
      const wrongBotRes = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-wrong-bot",
        interactionToken: "tok-wb",
        receivedByBot: "codex",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card3.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card3.approveNonce}`
      });
      expect(wrongBotRes.ok).toBe(false);
      expect(wrongBotRes.reason).toBe("only_paperclip_bot_handles_interactions");

      // 4) Valid click in default no-impersonation mode -> succeeds ONCE, outputs Paperclip UI + CLI/API #25976 command, ZERO admin/bot Paperclip call!
      const validDefault = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-valid-default",
        interactionToken: "tok-vd",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card3.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card3.approveNonce}`
      });
      expect(validDefault.ok).toBe(true);
      expect(validDefault.reason).toBe("degraded_to_authenticated_human_handoff");
      expect(fakePaperclip.humanDecisions).toHaveLength(0); // NEVER used board/admin token!

      const handoffReply = discord.interactionResponses.find(
        (r) => r.interactionId === "ix-a07-valid-default"
      )!;
      expect(handoffReply.content).toContain("禁止由管理员或 Bot 凭据代签");
      expect(handoffReply.content).toContain(`/issues/${issueId}`);
      expect(handoffReply.content).toContain("PATCH ");
      expect(handoffReply.content).toContain("expectedExecutionStageId");
      expect(handoffReply.content).toContain("#25976");
      expect(handoffReply.content).toContain("不授予 push / merge / release / deploy");

      // 5) Duplicate click & sibling button click MUST BOTH fail closed!
      const dupClick = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-dup",
        interactionToken: "tok-dup",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card3.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card3.approveNonce}`
      });
      expect(dupClick.ok).toBe(false);
      expect(dupClick.reason).toBe("already_consumed");

      const siblingClick = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-sibling",
        interactionToken: "tok-sib",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card3.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card3.requestChangesNonce}`
      });
      expect(siblingClick.ok).toBe(false);
      expect(siblingClick.reason).toBe("already_consumed");

      const degradedAudit = store
        .listAuditLogs({ issueId })
        .find((a) => a.action === "approval_degraded_no_impersonation");
      expect(degradedAudit).toBeDefined();
      expect(JSON.parse(degradedAudit!.detailJson).grantsPushOrDeploy).toBe(false);
    }

    // --- Scenario B: Paired personal human credential mode (strictly under human's OWN token) ---
    {
      const { fakePaperclip, discord, store, coordinator } = makeHarness({
        envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.humanOwnerPersonalToken }
      });

      const created = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-a07-dev-2",
        interactionToken: "tok-d2",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "A07 personal token check" }
      });
      const issueId = created.issueId!;
      const threadId = created.threadId!;

      fakePaperclip.submitDeveloperForReview(
        issueId,
        TEST_IDS.bots.antigravity.agentId,
        "[share] base_sha=1111111 head_sha=cccc333"
      );
      fakePaperclip.submitReviewerDecision(
        issueId,
        TEST_IDS.bots.codex.agentId,
        "approve",
        "[share] Ready for human acceptance"
      );
      await coordinator.updateCandidateSha(threadId, "1111111", "cccc333");

      const card = await coordinator.postApprovalCard({
        threadId,
        approverDiscordUserId: TEST_IDS.ownerDiscordUserId,
        candidateSha: "cccc333"
      });

      const approveRes = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-personal-ok",
        interactionToken: "tok-po",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card.approveNonce}`
      });
      expect(approveRes.ok).toBe(true);
      expect(fakePaperclip.humanDecisions).toHaveLength(1);
      expect(fakePaperclip.humanDecisions[0]!.tokenUsed).toBe(TEST_IDS.humanOwnerPersonalToken);
      expect(fakePaperclip.humanDecisions[0]!.tokenUsed).not.toBe(TEST_IDS.boardToken);
      expect((await fakePaperclip.getIssue(issueId)).status).toBe("done");

      const reply = discord.interactionResponses.find(
        (r) => r.interactionId === "ix-a07-personal-ok"
      )!;
      expect(reply.content).toContain("未授予");
      expect(reply.content).toContain("推送、合并、发布或部署权限");

      const audit = store
        .listAuditLogs({ issueId })
        .find((a) => a.action === "approval_executed_with_personal_token");
      expect(audit).toBeDefined();
      expect(JSON.parse(audit!.detailJson).grantsPushOrDeploy).toBe(false);

      // Duplicate click after personal-token approval MUST fail closed
      const dupAfterPersonal = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-personal-dup",
        interactionToken: "tok-pd",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card.approveNonce}`
      });
      expect(dupAfterPersonal.ok).toBe(false);
      expect(fakePaperclip.humanDecisions).toHaveLength(1);
    }

    // --- Scenario C: Board token passed into personal token env MUST NEVER impersonate ---
    {
      const { fakePaperclip, coordinator } = makeHarness({
        envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.boardToken }
      });

      const created = await coordinator.handleInteraction({
        kind: "command",
        interactionId: "ix-a07-dev-3",
        interactionToken: "tok-d3",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: TEST_IDS.parentChannelId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "task",
        options: { project: "demo", mode: "develop", request: "Board token impersonation guard" }
      });
      const issueId = created.issueId!;
      const threadId = created.threadId!;

      fakePaperclip.submitDeveloperForReview(
        issueId,
        TEST_IDS.bots.antigravity.agentId,
        "[share] base_sha=1111111 head_sha=dddd444"
      );
      fakePaperclip.submitReviewerDecision(
        issueId,
        TEST_IDS.bots.codex.agentId,
        "approve",
        "[share] LGTM"
      );
      await coordinator.updateCandidateSha(threadId, "1111111", "dddd444");
      const card = await coordinator.postApprovalCard({
        threadId,
        approverDiscordUserId: TEST_IDS.ownerDiscordUserId,
        candidateSha: "dddd444"
      });

      const res = await coordinator.handleInteraction({
        kind: "component",
        interactionId: "ix-a07-impersonate-guard",
        interactionToken: "tok-ig",
        receivedByBot: "paperclip",
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        messageId: card.messageId,
        userId: TEST_IDS.ownerDiscordUserId,
        customId: `pdt:approval:${card.approveNonce}`
      });
      // Falls back safely to handoff instead of submitting with boardToken!
      expect(res.reason).toBe("degraded_to_authenticated_human_handoff");
      expect(fakePaperclip.humanDecisions).toHaveLength(0);
    }
  });

  it("Regressions (#30/#32): periodic forceRescan preserves live Round-2 A07 approval cards and does not prematurely close Round-2 discuss", async () => {
    const { fakePaperclip, store, coordinator } = makeHarness({
      maxDiscussRounds: 2,
      envOverrides: { PAPERCLIP_HUMAN_OWNER_TOKEN: TEST_IDS.humanOwnerPersonalToken }
    });

    // 1. Develop task: Round 1 handoff (aaaa111) + Round 2 handoff (bbbb222) -> approval card bound to bbbb222
    const dev = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-reg-rescan-sha",
      interactionToken: "tok-rs",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Rescan SHA preservation" }
    });
    const devIssueId = dev.issueId!;
    const devThreadId = dev.threadId!;

    fakePaperclip.submitDeveloperForReview(
      devIssueId,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Round 1 handoff base_sha=1111111 head_sha=aaaa111"
    );
    fakePaperclip.submitReviewerDecision(
      devIssueId,
      TEST_IDS.bots.codex.agentId,
      "request_changes",
      "[share] Round 1 needs fix"
    );
    await coordinator.syncThread(devThreadId);
    await coordinator.drainOutbox();

    fakePaperclip.submitDeveloperForReview(
      devIssueId,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Round 2 handoff base_sha=1111111 head_sha=bbbb222"
    );
    fakePaperclip.submitReviewerDecision(
      devIssueId,
      TEST_IDS.bots.codex.agentId,
      "approve",
      "[share] Round 2 approved"
    );
    await coordinator.syncThread(devThreadId);
    await coordinator.drainOutbox();

    expect(store.getThreadBindingByThreadId(devThreadId)?.candidateHeadSha).toBe("bbbb222");

    const card = await coordinator.postApprovalCard({
      threadId: devThreadId,
      approverDiscordUserId: TEST_IDS.ownerDiscordUserId
    });

    // Trigger periodic full-window forceRescan (pulls BOTH Round 1 aaaa111 and Round 2 bbbb222!)
    await coordinator.syncThread(devThreadId, { forceRescan: true });
    await coordinator.drainOutbox();

    // Candidate SHA MUST stay bbbb222 and live approval card MUST NOT be invalidated!
    expect(store.getThreadBindingByThreadId(devThreadId)?.candidateHeadSha).toBe("bbbb222");
    expect(store.getApprovalChallenge(card.approveNonce)?.consumedAt).toBeNull();

    const approveRes = await coordinator.handleInteraction({
      kind: "component",
      interactionId: "ix-reg-rescan-approve",
      interactionToken: "tok-ra",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: devThreadId,
      messageId: card.messageId,
      userId: TEST_IDS.ownerDiscordUserId,
      customId: `pdt:approval:${card.approveNonce}`
    });
    expect(approveRes.ok).toBe(true);
    expect((await fakePaperclip.getIssue(devIssueId)).status).toBe("done");

    // 2. Discuss task: Round 1 completes -> advances to Round 2 -> only Antigravity responds in Round 2 ->
    // forceRescan (which includes historical Round 1 Codex comment!) MUST NOT prematurely close Round 2!
    const disc = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-reg-rescan-disc",
      interactionToken: "tok-rd2",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Rescan discuss round isolation" }
    });
    const discIssueId = disc.issueId!;
    const discThreadId = disc.threadId!;

    fakePaperclip.addServerComment(discIssueId, {
      body: "[share] Round 1 Antigravity proposal",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    fakePaperclip.addServerComment(discIssueId, {
      body: "[share] Round 1 Codex critique",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    await coordinator.syncThread(discThreadId);
    await coordinator.drainOutbox();
    expect(store.getThreadBindingByThreadId(discThreadId)?.discussRound).toBe(2);

    // Only Antigravity speaks in Round 2; Codex has NOT responded yet!
    fakePaperclip.addServerComment(discIssueId, {
      body: "[share] Round 2 Antigravity updated evidence",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    await coordinator.syncThread(discThreadId, { forceRescan: true });
    await coordinator.drainOutbox();

    const bindingAfterR2Partial = store.getThreadBindingByThreadId(discThreadId)!;
    expect(bindingAfterR2Partial.discussRound).toBe(2);
    expect(bindingAfterR2Partial.status).toBe("active"); // NOT prematurely awaiting_approval!
    expect(bindingAfterR2Partial.discussRespondedInRound).toEqual([TEST_IDS.bots.antigravity.agentId]);
  });
});
