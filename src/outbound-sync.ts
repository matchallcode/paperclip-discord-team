import { findBotByAgentId, findBotByRole, isBotEnabled } from "./config.js";
import {
  type ApprovalWorkflowContract,
  compareTimestamps,
  type CoordinatorContext,
  type DiscussAgentComment,
  type OutboundSyncContract,
  type OutboxDrainOptions,
  type OutboxDrainSummary,
  type ReconcileSummary,
  stripSharePrefix
} from "./coordinator-context.js";
import { DiscordApiError } from "./discord-client.js";
import { chunkDiscordMessage, redactText } from "./redaction.js";
import type { EnqueueOutboxItem } from "./store.js";
import type {
  BotRole,
  IssueCursorRecord,
  OutboxDeliveryRecord,
  PaperclipComment,
  PaperclipIssue,
  ProjectConfig,
  ThreadBinding
} from "./types.js";

const COMMENT_PAGE_SIZE = 100;
const MAX_FORWARD_PAGES_PER_TICK = 100;

type OutboundScopePhase =
  | "sync"
  | "subtask_sync"
  | "enqueue"
  | "retract"
  | "reconcile"
  | "drain";

type OutboundScopeCheckResult =
  | { status: "ok"; rootIssue: PaperclipIssue; sourceIssue?: PaperclipIssue }
  | { status: "out_of_scope"; reason: string; target: "root" | "source" }
  | { status: "unavailable"; reason: string; error: string };

// Abort the current page and pagination together; later pages must not advance its cursor.
class ScopeInterrupted extends Error {}

export class OutboundSync implements OutboundSyncContract {
  private readonly ctx: CoordinatorContext;
  private readonly approvalWorkflow: ApprovalWorkflowContract;
  private readonly activeRootLocks = new Set<string>();
  private readonly alertedUnknownOutboxIds = new Set<number>();
  private pollTickCount = 0;

  constructor(ctx: CoordinatorContext, approvalWorkflow: ApprovalWorkflowContract) {
    this.ctx = ctx;
    this.approvalWorkflow = approvalWorkflow;
  }

  // ---------- R4-03 Unified Outbound Project Isolation ----------

  private async verifyOutboundDeliveryScope(
    binding: ThreadBinding,
    sourceIssueId: string,
    phase: OutboundScopePhase
  ): Promise<OutboundScopeCheckResult> {
    const rootCheck = await this.ctx.verifyLiveIssueScope(binding, { allowTerminal: true });
    if (rootCheck.status === "out_of_scope") {
      return { status: "out_of_scope", reason: rootCheck.reason, target: "root" };
    }
    if (rootCheck.status === "unavailable") {
      return {
        status: "unavailable",
        reason: `${phase}_root_scope_unavailable`,
        error: rootCheck.error
      };
    }

    if (sourceIssueId && sourceIssueId !== binding.rootIssueId) {
      const sourceCheck = await this.ctx.verifyLiveIssueScope(binding, {
        targetIssueId: sourceIssueId,
        allowTerminal: true
      });
      if (sourceCheck.status === "out_of_scope") {
        return { status: "out_of_scope", reason: sourceCheck.reason, target: "source" };
      }
      if (sourceCheck.status === "unavailable") {
        return {
          status: "unavailable",
          reason: `${phase}_source_scope_unavailable`,
          error: sourceCheck.error
        };
      }
      const rollup = this.validateSubtaskForRollup(binding, sourceCheck.issue);
      if (!rollup.allowed) {
        return { status: "out_of_scope", reason: rollup.reason ?? "invalid_source", target: "source" };
      }
      return { status: "ok", rootIssue: rootCheck.issue, sourceIssue: sourceCheck.issue };
    }

    return { status: "ok", rootIssue: rootCheck.issue };
  }

  private auditOutboundScope(
    kind: "violation" | "unavailable",
    params: {
      phase: OutboundScopePhase;
      threadId: string;
      issueId: string;
      sourceIssueId: string;
      reason: string;
      target?: "root" | "source";
      error?: string;
      outboxId?: number;
      commentId?: string;
      quarantinedCount?: number;
      invalidatedChallenges?: number;
      nowIso?: string;
    }
  ): void {
    this.ctx.store.appendAuditLog({
      action: kind === "violation" ? "outbound_scope_violation" : "outbound_scope_unavailable",
      actorType: "system",
      actorId: "coordinator",
      issueId: params.issueId,
      threadId: params.threadId,
      outcome: params.reason,
      detail: {
        phase: params.phase,
        sourceIssueId: params.sourceIssueId,
        ...(params.target ? { target: params.target } : {}),
        ...(params.error !== undefined ? { error: params.error } : {}),
        ...(params.outboxId !== undefined ? { outboxId: params.outboxId } : {}),
        ...(params.commentId !== undefined ? { commentId: params.commentId } : {}),
        ...(params.quarantinedCount !== undefined
          ? { quarantinedCount: params.quarantinedCount }
          : {}),
        ...(params.invalidatedChallenges !== undefined
          ? { invalidatedChallenges: params.invalidatedChallenges }
          : {})
      },
      nowIso: params.nowIso ?? this.ctx.nowIso()
    });
  }

  private quarantineScopeViolation(
    binding: ThreadBinding,
    params: {
      phase: OutboundScopePhase;
      target: "root" | "source";
      reason: string;
      sourceIssueId: string;
      commentId?: string;
      nowIso?: string;
    }
  ): void {
    const nowIso = params.nowIso ?? this.ctx.nowIso();
    const isRoot = params.target === "root";
    const quarantinedCount = isRoot
      ? this.ctx.store.quarantineOutboxForThread(binding.threadId, params.reason, nowIso)
      : this.ctx.store.quarantineOutboxForIssue(
          binding.threadId,
          params.sourceIssueId,
          params.reason,
          nowIso
        );
    const invalidatedChallenges = isRoot
      ? this.ctx.store.invalidateChallengesForIssue(binding.rootIssueId, "scope_mismatch", nowIso)
      : undefined;
    this.auditOutboundScope("violation", {
      phase: params.phase,
      threadId: binding.threadId,
      issueId: isRoot ? binding.rootIssueId : params.sourceIssueId,
      sourceIssueId: params.sourceIssueId,
      target: params.target,
      reason: params.reason,
      commentId: params.commentId,
      quarantinedCount,
      invalidatedChallenges,
      nowIso
    });
  }

  // A preceding Discord request may have taken long enough for project membership to change.
  // Always recheck at the next side effect, even when draining a single batch.
  private async verifyOutboxRowScope(
    row: OutboxDeliveryRecord,
    phase: "reconcile" | "drain"
  ): Promise<{ status: "ok" } | { status: "quarantined" } | { status: "unavailable"; error: string }> {
    const binding = this.ctx.store.getThreadBindingByThreadId(row.threadId);
    const sourceIssueId = row.sourceIssueId ?? row.issueId;
    if (!binding) {
      const nowTs = this.ctx.nowIso();
      this.ctx.store.markOutboxScopeMismatch(row.id, "thread_binding_not_found", nowTs);
      this.alertedUnknownOutboxIds.delete(row.id);
      this.auditOutboundScope("violation", {
        phase,
        threadId: row.threadId,
        issueId: row.issueId,
        sourceIssueId,
        target: "root",
        reason: "thread_binding_not_found",
        outboxId: row.id,
        commentId: row.commentId,
        nowIso: nowTs
      });
      return { status: "quarantined" };
    }

    const scope = await this.verifyOutboundDeliveryScope(binding, sourceIssueId, phase);
    if (scope.status === "out_of_scope") {
      const nowTs = this.ctx.nowIso();
      this.ctx.store.markOutboxScopeMismatch(row.id, scope.reason, nowTs);
      this.alertedUnknownOutboxIds.delete(row.id);
      if (scope.target === "root") {
        this.ctx.store.invalidateChallengesForIssue(binding.rootIssueId, "scope_mismatch", nowTs);
      }
      this.auditOutboundScope("violation", {
        phase,
        threadId: row.threadId,
        issueId: row.issueId,
        sourceIssueId,
        target: scope.target,
        reason: scope.reason,
        outboxId: row.id,
        commentId: row.commentId,
        nowIso: nowTs
      });
      return { status: "quarantined" };
    }

    if (scope.status === "unavailable") {
      this.auditOutboundScope("unavailable", {
        phase,
        threadId: row.threadId,
        issueId: row.issueId,
        sourceIssueId,
        reason: scope.reason,
        error: scope.error,
        outboxId: row.id,
        commentId: row.commentId
      });
      return { status: "unavailable", error: scope.error };
    }

    return { status: "ok" };
  }

  // ---------- Outbound Polling, Subtask Rollup & P1-03 / R2-01 / R2-05 / R3-02 / R3-03 / R4-01 / R4-03 Hooks ----------

  private async drainPendingDiscussDispatchesForThread(threadId?: string): Promise<void> {
    if (typeof this.approvalWorkflow.drainPendingDiscussDispatches === "function") {
      await this.approvalWorkflow.drainPendingDiscussDispatches(threadId);
    }
  }

  async syncAllThreads(options: { forceRescan?: boolean } = {}): Promise<void> {
    this.pollTickCount += 1;
    const rescanEvery = this.ctx.config.reliability.rescanEveryNTicks ?? 6;
    const shouldRescan = options.forceRescan === true || this.pollTickCount % rescanEvery === 0;
    // Do not change startup, forced recovery, explicit syncThread, approvals,
    // inbound, outbox or reconnect cadence. A stale rescan always fails open
    // to a full live check. No cached result can authorize a delivery.
    const deferIdle = this.ctx.config.reliability.idleDiscussionRescan === true &&
      this.pollTickCount > 1 && !shouldRescan;
    const bindings = deferIdle
      ? this.ctx.store.listPollBindings(this.ctx.nowIso())
      : this.ctx.store.listThreadBindings();
    const maxConcurrency = this.ctx.config.reliability.maxConcurrentTasks;

    // Bounded cross-task concurrency pool
    let index = 0;
    const worker = async (): Promise<void> => {
      while (index < bindings.length) {
        const current = bindings[index]!;
        index += 1;
        await this.syncThread(current.threadId, { forceRescan: shouldRescan });
      }
    };

    const workers = Array.from(
      { length: Math.min(maxConcurrency, bindings.length) },
      () => worker()
    );
    await Promise.all(workers);
  }

  async syncThread(
    threadId: string,
    options: { forceRescan?: boolean; extraSubtasks?: PaperclipIssue[] } = {}
  ): Promise<void> {
    const binding = this.ctx.store.getThreadBindingByThreadId(threadId);
    if (!binding) return;

    // Strict per-task serialization invariant (DESIGN.md §3)
    if (this.activeRootLocks.has(binding.rootIssueId)) {
      return;
    }
    this.activeRootLocks.add(binding.rootIssueId);

    try {
      // R4-03 Gate 1: Verify live root project/company scope BEFORE reading comments,
      // draining discuss dispatches, reconciling approvals, posting escalations, or discovering subtasks.
      const rootScope = await this.verifyOutboundDeliveryScope(
        binding,
        binding.rootIssueId,
        "sync"
      );
      if (rootScope.status === "out_of_scope") {
        this.quarantineScopeViolation(binding, {
          phase: "sync",
          target: "root",
          reason: rootScope.reason,
          sourceIssueId: binding.rootIssueId
        });
        return;
      }
      if (rootScope.status === "unavailable") {
        this.auditOutboundScope("unavailable", {
          phase: "sync",
          threadId: binding.threadId,
          issueId: binding.rootIssueId,
          sourceIssueId: binding.rootIssueId,
          reason: rootScope.reason,
          error: rootScope.error
        });
        return;
      }
      const rootIssue = rootScope.rootIssue;

      // R2-05: Drain pre-existing pending/failed discuss round dispatches from prior ticks or
      // restarts BEFORE ingesting new comments (avoids double-draining a fresh failure within
      // the same syncThread() tick while guaranteeing recovery on next tick / startup).
      if (binding.mode === "discuss") {
        await this.drainPendingDiscussDispatchesForThread(binding.threadId);
      }

      const isTerminal = this.ctx.isTerminalIssueStatus(rootIssue.status);
      const doRescan = options.forceRescan === true || isTerminal;

      const observedRootComments = new Map<string, PaperclipComment>();
      const { fullHistoryObserved: observedRootCommentsComplete } =
        await this.syncSingleIssueIntoThread(
          binding,
          rootIssue,
          rootIssue,
          doRescan,
          observedRootComments
        );

      // R2-01 / R3-02 / R3-03 / R4-01: Reconcile retracted handoffs & formal review approval evidence
      // ONLY after root issue comments are synced, strictly delegating to verifyLiveReviewApprovalEvidence.
      const postCommentSyncBinding =
        this.ctx.store.getThreadBindingByThreadId(binding.threadId) ?? binding;
      await this.reconcileReviewedHeadSha(
        postCommentSyncBinding,
        rootIssue,
        observedRootComments,
        observedRootCommentsComplete
      );

      // Reload latest binding AFTER comment sync + reviewed SHA binding so candidateHeadSha
      // and reviewedHeadSha are immediately available for P1-03 / R2-01 approval reconciliation!
      const latestBinding =
        this.ctx.store.getThreadBindingByThreadId(binding.threadId) ?? postCommentSyncBinding;

      // P1-03 + R2-01: Automatic production approval card trigger / stale stage invalidation
      await this.approvalWorkflow.reconcilePendingApprovalStage(latestBinding, rootIssue);

      // Check A06 3rd-round escalation notice on root issue
      this.checkAndEnqueueEscalationNotice(latestBinding, rootIssue);

      // Discover & validate subtasks for A01 controlled rollup
      const discoveredChildren: PaperclipIssue[] = [];
      if (this.ctx.paperclip.listChildIssues) {
        try {
          const children = await this.ctx.paperclip.listChildIssues(
            binding.rootIssueId,
            binding.companyId
          );
          discoveredChildren.push(...children);
        } catch {
          // Graceful if endpoint is unavailable
        }
      }
      if (options.extraSubtasks) {
        discoveredChildren.push(...options.extraSubtasks);
      }

      const seenChildIds = new Set<string>([binding.rootIssueId]);
      for (const child of discoveredChildren) {
        if (seenChildIds.has(child.id)) continue;
        seenChildIds.add(child.id);

        const rollupCheck = this.validateSubtaskForRollup(latestBinding, child);
        if (!rollupCheck.allowed) {
          const nowIso = this.ctx.nowIso();
          this.ctx.store.appendAuditLog({
            action: "subtask_rollup_rejected",
            actorType: "system",
            actorId: "coordinator",
            issueId: child.id,
            threadId: latestBinding.threadId,
            outcome: rollupCheck.reason ?? "rejected",
            detail: { rootIssueId: latestBinding.rootIssueId, childIssueId: child.id },
            nowIso
          });
          if (
            rollupCheck.reason === "company_mismatch" ||
            rollupCheck.reason === "project_mismatch" ||
            rollupCheck.reason === "ancestor_company_mismatch" ||
            rollupCheck.reason === "ancestor_project_mismatch"
          ) {
            this.quarantineScopeViolation(latestBinding, {
              phase: "subtask_sync",
              target: "source",
              reason: rollupCheck.reason,
              sourceIssueId: child.id,
              nowIso
            });
          }
          continue;
        }

        // R4-03 Gate 2: Live scope check for subtask + root BEFORE syncing child comments
        const childScope = await this.verifyOutboundDeliveryScope(
          latestBinding,
          child.id,
          "subtask_sync"
        );
        if (childScope.status === "out_of_scope") {
          this.quarantineScopeViolation(latestBinding, {
            phase: "subtask_sync",
            target: childScope.target,
            reason: childScope.reason,
            sourceIssueId: child.id
          });
          if (childScope.target === "root") return;
          continue;
        }
        if (childScope.status === "unavailable") {
          this.auditOutboundScope("unavailable", {
            phase: "subtask_sync",
            threadId: latestBinding.threadId,
            issueId: child.id,
            sourceIssueId: child.id,
            reason: childScope.reason,
            error: childScope.error
          });
          continue;
        }

        await this.syncSingleIssueIntoThread(
          latestBinding,
          childScope.rootIssue,
          childScope.sourceIssue ?? child,
          doRescan
        );
      }
    } catch (err) {
      if (!(err instanceof ScopeInterrupted)) throw err;
    } finally {
      this.activeRootLocks.delete(binding.rootIssueId);
    }
  }

  validateSubtaskForRollup(
    binding: ThreadBinding,
    child: PaperclipIssue
  ): { allowed: boolean; reason?: string; depth?: number } {
    if (child.companyId !== binding.companyId) {
      return { allowed: false, reason: "company_mismatch" };
    }
    if (child.projectId !== binding.projectId) {
      return { allowed: false, reason: "project_mismatch" };
    }

    const maxDepth = this.ctx.config.reliability.maxSubtaskDepth ?? 3;
    const visited = new Set<string>([child.id]);

    // Check explicit parentId direct link first
    if (child.parentId === binding.rootIssueId) {
      if (child.ancestors && child.ancestors.length > 0) {
        for (const anc of child.ancestors) {
          if (visited.has(anc.id)) return { allowed: false, reason: "cycle_detected" };
          visited.add(anc.id);
        }
      }
      return { allowed: true, depth: 1 };
    }

    // Verify full ancestor chain up to rootIssueId with cycle & depth enforcement
    const ancestors = child.ancestors ?? [];
    if (ancestors.length === 0) {
      return { allowed: false, reason: "not_descendant_of_root" };
    }

    let depth = 0;
    for (const anc of ancestors) {
      if (visited.has(anc.id)) {
        return { allowed: false, reason: "cycle_detected" };
      }
      visited.add(anc.id);
      if (anc.companyId && anc.companyId !== binding.companyId) {
        return { allowed: false, reason: "ancestor_company_mismatch" };
      }
      if (anc.projectId && anc.projectId !== binding.projectId) {
        return { allowed: false, reason: "ancestor_project_mismatch" };
      }
      depth += 1;
      if (depth > maxDepth) {
        return { allowed: false, reason: "max_subtask_depth_exceeded" };
      }
      if (anc.id === binding.rootIssueId) {
        return { allowed: true, depth };
      }
    }

    return { allowed: false, reason: "not_descendant_of_root" };
  }

  // ---------- P1-02 Continuous Forward Pagination & Separate Non-Advancing Tail Rescan ----------

  private async syncSingleIssueIntoThread(
    binding: ThreadBinding,
    rootIssue: PaperclipIssue,
    issue: PaperclipIssue,
    doRescan: boolean,
    observedComments?: Map<string, PaperclipComment>
  ): Promise<{ fullHistoryObserved: boolean }> {
    const project = this.ctx.config.projects[binding.projectAlias];
    if (!project) return { fullHistoryObserved: false };

    const initialCursor = this.ctx.store.getIssueCursor(issue.id);
    const forwardCursor = initialCursor?.lastCommentId ?? undefined;
    let fullHistoryObserved = false;

    const runForwardScan = async (
      afterCommentId?: string
    ): Promise<{ returnedAny: boolean; truncated: boolean }> => {
      let returnedAny = false;
      const result = await this.ctx.listAllCommentsAscending(issue.id, {
        afterCommentId,
        maxPages: MAX_FORWARD_PAGES_PER_TICK,
        pageSize: COMMENT_PAGE_SIZE,
        onPage: async (page) => {
          returnedAny = true;
          if (observedComments) {
            for (const c of page) {
              observedComments.set(c.id, c);
            }
          }
          await this.processCommentPage({
            binding,
            rootIssue,
            issue,
            project,
            rawComments: page,
            mode: "forward"
          });
        }
      });
      return { returnedAny, truncated: result.truncated };
    };

    // 1. Continuous contiguous ascending forward pagination (order=asc, limit=100).
    //    Each contiguous page commits outbox rows + monotonic cursor atomically via onPage!
    const forwardScan = await runForwardScan(forwardCursor);
    const forwardReturnedAny = forwardScan.returnedAny;
    if (!forwardCursor && !forwardScan.truncated) {
      fullHistoryObserved = true;
    }

    // 2. Separate tail rescan window (NEVER advances last_comment_id on normal rescan!).
    //    If forward poll on a non-null anchor returned [] while tail rescan detects newer comments
    //    (Paperclip v2026.1221.0 deleted-anchor CTE quirk #16), recover contiguously from start in
    //    ascending pages so zero intermediate comments can ever be skipped!
    if (doRescan) {
      const recentDesc = await this.ctx.paperclip.listComments(issue.id, {
        order: "desc",
        limit: this.ctx.config.reliability.rescanWindowSize
      });

      if (observedComments) {
        for (const c of recentDesc) {
          observedComments.set(c.id, c);
        }
      }

      const hasDeletedAnchorGap =
        !forwardReturnedAny &&
        Boolean(initialCursor?.lastCommentId) &&
        recentDesc.some((c) => isCommentNewerThanCursor(c, initialCursor!));

      if (hasDeletedAnchorGap) {
        const recoveryScan = await runForwardScan(undefined);
        if (!recoveryScan.truncated) {
          fullHistoryObserved = true;
        }

        // Stamp last_rescan_at without modifying the contiguously recovered cursor
        this.ctx.store.enqueueRescanOnlyWithoutAdvancingCursor({
          issueId: issue.id,
          threadId: binding.threadId,
          rootIssueId: binding.rootIssueId,
          items: [],
          nowIso: this.ctx.nowIso()
        });
      } else {
        await this.processCommentPage({
          binding,
          rootIssue,
          issue,
          project,
          rawComments: recentDesc,
          mode: "rescan"
        });
      }
    }

    return { fullHistoryObserved };
  }

  private async processCommentPage(params: {
    binding: ThreadBinding;
    rootIssue: PaperclipIssue;
    issue: PaperclipIssue;
    project: ProjectConfig;
    rawComments: PaperclipComment[];
    mode: "forward" | "rescan";
  }): Promise<{ lastComment: PaperclipComment | null; insertedCommentIds: string[] }> {
    const { binding, rootIssue, issue, project, rawComments, mode } = params;

    // Normalize chronological order (createdAt ASC, id ASC) so scrambled pages stay deterministic (A02)
    const sorted = [...rawComments].sort((a, b) => {
      const cmp = compareTimestamps(a.createdAt, b.createdAt);
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });

    if (sorted.length === 0) {
      if (mode === "rescan") {
        this.ctx.store.enqueueRescanOnlyWithoutAdvancingCursor({
          issueId: issue.id,
          threadId: binding.threadId,
          rootIssueId: binding.rootIssueId,
          items: [],
          nowIso: this.ctx.nowIso()
        });
      }
      return { lastComment: null, insertedCommentIds: [] };
    }

    const isSubtask = issue.id !== binding.rootIssueId;
    const allowRootDeveloperHandoff = !isSubtask && binding.mode === "develop";
    const designated = allowRootDeveloperHandoff
      ? this.ctx.resolveDesignatedDevAndReviewer(rootIssue, binding)
      : { developerAgentId: null, reviewerAgentId: null };
    const designatedDeveloper = designated.developerAgentId;
    const designatedReviewer = designated.reviewerAgentId;

    const outboxBatch: EnqueueOutboxItem[] = [];
    const agentCommentsForDiscuss: Array<DiscussAgentComment & { commentId: string }> = [];
    const handoffShaCandidates: Array<{
      commentId: string;
      commentIndex: number;
      createdAt: string;
      baseSha: string;
      headSha: string;
      developerAgentId: string;
    }> = [];

    for (let commentIndex = 0; commentIndex < sorted.length; commentIndex += 1) {
      const comment = sorted[commentIndex]!;
      // Handle tombstone retraction (deletedAt != null)
      if (comment.deletedAt) {
        await this.retractCommentInDiscord(binding, issue.id, comment.id);
        // R3-02: If the currently bound developer handoff comment was tombstoned, immediately
        // clear candidate/reviewed handoff state and invalidate open approval challenges.
        if (allowRootDeveloperHandoff) {
          const latestForRetract =
            this.ctx.store.getThreadBindingByThreadId(binding.threadId) ?? binding;
          if (latestForRetract.handoffCommentId === comment.id) {
            this.clearRetractedHandoffBinding(
              latestForRetract,
              comment.id,
              "tombstoned_in_comment_sync"
            );
          }
        }
        continue;
      }

      // Drop internal / noSync / own human-echo comments
      if (comment.noSync === true || comment.internal === true) {
        continue;
      }
      if (
        comment.kvLabels?.pdt_source === "discord_human" ||
        comment.body.startsWith("[Discord 人工补充")
      ) {
        continue;
      }

      // Determine authoritative sender strictly from server authorAgentId (A10, A11 — body cannot spoof!)
      let targetRole: BotRole;
      let displayName: string;

      if (comment.authorAgentId) {
        if (!project.allowedAgentIds.includes(comment.authorAgentId)) {
          this.ctx.store.appendAuditLog({
            action: "outbound_blocked_unauthorized_agent",
            actorType: "system",
            actorId: comment.authorAgentId,
            issueId: issue.id,
            threadId: binding.threadId,
            outcome: "blocked",
            detail: { commentId: comment.id },
            nowIso: this.ctx.nowIso()
          });
          continue;
        }
        const bot = findBotByAgentId(this.ctx.config, comment.authorAgentId);
        if (!bot || !isBotEnabled(bot, bot.role)) {
          this.ctx.store.appendAuditLog({
            action: "outbound_blocked_unknown_or_disabled_author",
            actorType: "system",
            actorId: comment.authorAgentId,
            issueId: issue.id,
            threadId: binding.threadId,
            outcome: "blocked_no_impersonation",
            detail: { commentId: comment.id },
            nowIso: this.ctx.nowIso()
          });
          continue;
        }
        targetRole = bot.role;
        displayName = bot.displayName ?? bot.role;
      } else {
        targetRole = "paperclip";
        displayName = "Paperclip";
      }

      // Shareability gate (DESIGN.md §2.2)
      if (!this.ctx.isCommentShareable(comment, project)) {
        continue;
      }

      const strippedBody = stripSharePrefix(comment.body);

      // R2-01: Extract candidate SHA ONLY from formal root-issue handoffs authored by the
      // designated developer (NEVER from child/subtask issues, reviewers, humans, other agents,
      // blockquotes, fenced code blocks, or casual head_sha-only mentions).
      if (
        allowRootDeveloperHandoff &&
        designatedDeveloper &&
        comment.authorAgentId === designatedDeveloper &&
        (!designatedReviewer || comment.authorAgentId !== designatedReviewer) &&
        (!comment.authorType || comment.authorType === "agent")
      ) {
        const formalHandoff = this.ctx.extractFormalDeveloperHandoff(comment, strippedBody);
        if (formalHandoff) {
          handoffShaCandidates.push({
            commentId: comment.id,
            commentIndex,
            createdAt: comment.createdAt,
            baseSha: formalHandoff.baseSha,
            headSha: formalHandoff.headSha,
            developerAgentId: designatedDeveloper
          });
        }
      }

      // Redact secrets & neutralize mass mentions (A04)
      const isSystem = targetRole === "paperclip";
      const redacted = redactText(strippedBody, { isSystemSummary: isSystem });

      const issueLabel = issue.identifier ?? issue.id;
      const rootLabel = rootIssue.identifier ?? rootIssue.id;
      const headerPrefix = isSubtask
        ? `**${displayName}** · ${redacted.sourceTag} · 子任务 \`${issueLabel}\` (父任务 \`${rootLabel}\`)`
        : `**${displayName}** · ${redacted.sourceTag} · \`${issueLabel}\``;

      const chunks = chunkDiscordMessage({
        headerPrefix,
        body: redacted.text,
        issueId: issue.id,
        commentId: comment.id,
        threadId: binding.threadId,
        revision: 1
      });

      for (const chunk of chunks) {
        outboxBatch.push({
          issueId: issue.id,
          sourceIssueId: issue.id,
          commentId: comment.id,
          threadId: binding.threadId,
          revision: 1,
          chunkIndex: chunk.chunkIndex,
          chunkTotal: chunk.chunkTotal,
          botRole: targetRole,
          sourceTag: redacted.sourceTag,
          originMarker: chunk.originMarker,
          payloadText: chunk.content
        });
      }

      // Track discuss agent responses (root issue OR delegated child issue in discuss mode!)
      if (binding.mode === "discuss" && comment.authorAgentId) {
        agentCommentsForDiscuss.push({
          commentId: comment.id,
          agentId: comment.authorAgentId,
          body: strippedBody
        });
      }
    }

    await this.requirePageScope(binding, issue.id, "enqueue");
    const lastComment = sorted[sorted.length - 1]!;
    const { insertedCommentIds } =
      mode === "forward"
        ? this.ctx.store.enqueueForwardPageAndAdvanceCursor({
            issueId: issue.id,
            threadId: binding.threadId,
            rootIssueId: binding.rootIssueId,
            items: outboxBatch,
            nextCursorCommentId: lastComment.id,
            nextCursorCreatedAt: lastComment.createdAt,
            nowIso: this.ctx.nowIso()
          })
        : this.ctx.store.enqueueRescanOnlyWithoutAdvancingCursor({
            issueId: issue.id,
            threadId: binding.threadId,
            rootIssueId: binding.rootIssueId,
            items: outboxBatch,
            nowIso: this.ctx.nowIso()
          });

    if (insertedCommentIds.length > 0) {
      const newlyInsertedSet = new Set(insertedCommentIds);

      // R2-01 / R4-01: Apply verified root-developer handoff updates ONLY for newly inserted root
      // comments (strictly chronological — an older replayed comment can never overwrite a newer handoff).
      if (allowRootDeveloperHandoff && handoffShaCandidates.length > 0) {
        const preHandoffBinding =
          this.ctx.store.getThreadBindingByThreadId(binding.threadId) ?? binding;
        const existingHandoffIndex = preHandoffBinding.handoffCommentId
          ? sorted.findIndex((c) => c.id === preHandoffBinding.handoffCommentId)
          : -1;

        const newHandoffs = handoffShaCandidates.filter((c) => {
          if (!newlyInsertedSet.has(c.commentId)) return false;
          if (existingHandoffIndex >= 0) {
            return c.commentIndex > existingHandoffIndex;
          }
          if (preHandoffBinding.candidateHandoffAt) {
            const cmp = compareTimestamps(c.createdAt, preHandoffBinding.candidateHandoffAt);
            if (cmp < 0) return false;
            if (
              cmp === 0 &&
              preHandoffBinding.handoffCommentId &&
              c.commentId.localeCompare(preHandoffBinding.handoffCommentId) <= 0
            ) {
              return false;
            }
          }
          return true;
        });
        const latestNewHandoff = newHandoffs[newHandoffs.length - 1];
        if (latestNewHandoff) {
          const prePendingApproval = this.ctx.detectPendingHumanApprovalStage(rootIssue);
          const handoffResult = this.ctx.store.recordVerifiedDeveloperHandoff(
            binding.threadId,
            {
              baseSha: latestNewHandoff.baseSha,
              headSha: latestNewHandoff.headSha,
              handoffCommentId: latestNewHandoff.commentId,
              handoffCreatedAt: latestNewHandoff.createdAt,
              developerAgentId: latestNewHandoff.developerAgentId
            },
            this.ctx.nowIso()
          );

          if (handoffResult.shaChanged || !preHandoffBinding.handoffCommentId) {
            const invalidatedReviewedStageAttemptId =
              prePendingApproval?.stageAttemptId &&
              handoffResult.shaChanged &&
              preHandoffBinding.reviewedStageAttemptId === prePendingApproval.stageAttemptId
                ? prePendingApproval.stageAttemptId
                : null;

            this.ctx.store.appendAuditLog({
              action: "verified_developer_handoff_recorded",
              actorType: "system",
              actorId: latestNewHandoff.developerAgentId,
              issueId: binding.rootIssueId,
              threadId: binding.threadId,
              outcome: handoffResult.shaChanged ? "sha_updated_requires_review" : "recorded",
              detail: {
                commentId: latestNewHandoff.commentId,
                handoffCommentId: latestNewHandoff.commentId,
                baseSha: latestNewHandoff.baseSha,
                previousHeadSha: handoffResult.previousHeadSha,
                newHeadSha: latestNewHandoff.headSha,
                invalidatedChallenges: handoffResult.invalidatedChallenges,
                invalidatedReviewedStageAttemptId
              },
              nowIso: this.ctx.nowIso()
            });
          }
        }
      }

      // Advance discuss round controller ONLY for newly inserted agent comments
      const newDiscussComments = agentCommentsForDiscuss.filter((c) =>
        newlyInsertedSet.has(c.commentId)
      );
      if (newDiscussComments.length > 0) {
        await this.approvalWorkflow.advanceDiscussRoundController(
          binding.threadId,
          newDiscussComments
        );
      }
    }

    return { lastComment, insertedCommentIds };
  }

  private clearRetractedHandoffBinding(
    binding: ThreadBinding,
    handoffCommentId: string,
    detailReason: string
  ): void {
    const nowIso = this.ctx.nowIso();
    const cleared = this.ctx.store.clearReviewedHandoffState(
      binding.threadId,
      "handoff_retracted",
      nowIso
    );
    this.ctx.store.appendAuditLog({
      action: "handoff_retracted_approval_invalidated",
      actorType: "system",
      actorId: "coordinator",
      issueId: binding.rootIssueId,
      threadId: binding.threadId,
      outcome: "invalidated",
      detail: {
        handoffCommentId,
        previousCandidateHeadSha: binding.candidateHeadSha,
        previousReviewedHeadSha: binding.reviewedHeadSha ?? null,
        previousReviewedStageAttemptId: binding.reviewedStageAttemptId ?? null,
        invalidatedChallenges: cleared.invalidatedChallenges,
        reason: detailReason
      },
      nowIso
    });
  }

  private async reconcileReviewedHeadSha(
    binding: ThreadBinding,
    rootIssue: PaperclipIssue,
    observedRootComments: Map<string, PaperclipComment>,
    observedRootCommentsComplete: boolean
  ): Promise<void> {
    if (binding.mode !== "develop") {
      return;
    }

    const sortedObserved = observedRootCommentsComplete
      ? Array.from(observedRootComments.values()).sort((a, b) => {
          const cmp = compareTimestamps(a.createdAt, b.createdAt);
          return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
        })
      : undefined;

    const evidence = await this.ctx.verifyLiveReviewApprovalEvidence({
      binding,
      issue: rootIssue,
      ...(sortedObserved ? { comments: sortedObserved, commentsTruncated: false } : {})
    });

    const nowIso = this.ctx.nowIso();

    if (evidence.status === "verified") {
      if (!evidence.alreadyRecorded) {
        this.ctx.store.recordReviewedHandoff(
          binding.threadId,
          {
            reviewedHeadSha: evidence.candidateHeadSha,
            reviewedDecisionId: evidence.decisionId,
            reviewedStageId: evidence.stageId,
            reviewedStageAttemptId: evidence.stageAttemptId,
            reviewedByAgentId: evidence.reviewerAgentId,
            reviewedEvidenceCommentId: evidence.evidenceCommentId
          },
          nowIso
        );
        this.ctx.store.appendAuditLog({
          action: "reviewed_head_sha_bound",
          actorType: "system",
          actorId: "coordinator",
          issueId: rootIssue.id,
          threadId: binding.threadId,
          outcome: "bound",
          detail: {
            candidateHeadSha: evidence.candidateHeadSha,
            handoffCommentId: evidence.handoffCommentId,
            reviewerCommentId: evidence.evidenceCommentId,
            reviewerAgentId: evidence.reviewerAgentId,
            stageId: evidence.stageId,
            stageAttemptId: evidence.stageAttemptId,
            decisionId: evidence.decisionId
          },
          nowIso
        });
      }
      return;
    }

    if (evidence.status === "retracted_handoff") {
      this.clearRetractedHandoffBinding(
        binding,
        binding.handoffCommentId ?? evidence.latestHandoffCommentId ?? "unknown",
        evidence.reason
      );
      return;
    }

    if (evidence.status === "retracted_approval") {
      this.ctx.store.recordReviewedHandoff(binding.threadId, { reviewedHeadSha: null }, nowIso);
      const invalidatedChallenges = this.ctx.store.invalidateChallengesForIssue(
        rootIssue.id,
        "review_approval_retracted",
        nowIso
      );
      this.ctx.store.appendAuditLog({
        action: "review_approval_retracted_invalidated",
        actorType: "system",
        actorId: "coordinator",
        issueId: rootIssue.id,
        threadId: binding.threadId,
        outcome: "invalidated",
        detail: {
          candidateHeadSha: binding.candidateHeadSha ?? null,
          handoffCommentId: binding.handoffCommentId ?? null,
          stageId: rootIssue.executionState?.currentStageId ?? null,
          stageAttemptId: rootIssue.executionState?.currentStageAttemptId ?? null,
          invalidatedReviewedStageAttemptId: evidence.invalidateStageAttemptId ?? null,
          invalidateStageAttemptId: evidence.invalidateStageAttemptId ?? null,
          reason: evidence.reason,
          invalidatedChallenges
        },
        nowIso
      });
      return;
    }

    if (evidence.status === "superseded_handoff" || evidence.status === "unverified") {
      const hadReviewed = Boolean(binding.reviewedHeadSha || binding.reviewedStageAttemptId);
      if (hadReviewed) {
        this.ctx.store.recordReviewedHandoff(binding.threadId, { reviewedHeadSha: null }, nowIso);
      }
      const invalidateReason =
        evidence.status === "superseded_handoff"
          ? "candidate_sha_changed"
          : evidence.reason || "review_unverified";
      const invalidatedChallenges = this.ctx.store.invalidateChallengesForIssue(
        rootIssue.id,
        invalidateReason,
        nowIso
      );
      if (hadReviewed || invalidatedChallenges > 0 || evidence.invalidateStageAttemptId) {
        this.ctx.store.appendAuditLog({
          action:
            evidence.status === "superseded_handoff"
              ? "review_handoff_superseded_invalidated"
              : "review_evidence_unverified_invalidated",
          actorType: "system",
          actorId: "coordinator",
          issueId: rootIssue.id,
          threadId: binding.threadId,
          outcome: evidence.reason,
          detail: {
            candidateHeadSha: binding.candidateHeadSha ?? null,
            handoffCommentId: evidence.latestHandoffCommentId ?? binding.handoffCommentId ?? null,
            latestCandidateHeadSha: evidence.latestCandidateHeadSha ?? null,
            latestHandoffCommentId: evidence.latestHandoffCommentId ?? null,
            invalidatedReviewedStageAttemptId: evidence.invalidateStageAttemptId ?? null,
            invalidateStageAttemptId: evidence.invalidateStageAttemptId ?? null,
            invalidatedChallenges
          },
          nowIso
        });
      }
    }
  }

  private async requirePageScope(
    binding: ThreadBinding,
    sourceIssueId: string,
    phase: "enqueue" | "retract",
    commentId?: string
  ): Promise<void> {
    // R4-03 Gate 3: Recheck after comment fetch and before Discord retraction side effects.
    const scope = await this.verifyOutboundDeliveryScope(binding, sourceIssueId, phase);
    if (scope.status === "out_of_scope") {
      this.quarantineScopeViolation(binding, {
        phase,
        target: scope.target,
        reason: scope.reason,
        sourceIssueId,
        commentId
      });
      throw new ScopeInterrupted(scope.reason);
    }
    if (scope.status === "unavailable") {
      this.auditOutboundScope("unavailable", {
        phase,
        threadId: binding.threadId,
        issueId: sourceIssueId,
        sourceIssueId,
        reason: scope.reason,
        error: scope.error,
        commentId
      });
      throw new ScopeInterrupted(scope.reason);
    }
  }

  private async retractCommentInDiscord(
    binding: ThreadBinding,
    sourceIssueId: string,
    commentId: string
  ): Promise<void> {
    const issueId = sourceIssueId;
    const threadId = binding.threadId;
    this.ctx.store.cancelPendingOutboxByComment(issueId, commentId, this.ctx.nowIso());
    const sentRows = this.ctx.store.findSentOutboxByComment(issueId, commentId);
    for (const row of sentRows) {
      if (!row.discordMessageId) continue;
      await this.requirePageScope(binding, sourceIssueId, "retract", commentId);
      try {
        await this.ctx.discord.editMessage(row.botRole, row.threadId, row.discordMessageId, {
          content: `[系统摘要] 该条评论已在 Paperclip 撤回。 ${row.originMarker}`
        });
        this.ctx.store.markOutboxRetracted(row.id, "edited_tombstone", this.ctx.nowIso());
        this.ctx.store.appendAuditLog({
          action: "comment_retracted",
          actorType: "system",
          actorId: row.botRole,
          issueId,
          threadId,
          outcome: "edited_tombstone",
          detail: { commentId, discordMessageId: row.discordMessageId },
          nowIso: this.ctx.nowIso()
        });
      } catch (editErr) {
        await this.requirePageScope(binding, sourceIssueId, "retract", commentId);
        try {
          await this.ctx.discord.deleteMessage(row.botRole, row.threadId, row.discordMessageId);
          this.ctx.store.markOutboxRetracted(row.id, "deleted_message", this.ctx.nowIso());
          this.ctx.store.appendAuditLog({
            action: "comment_retracted",
            actorType: "system",
            actorId: row.botRole,
            issueId,
            threadId,
            outcome: "deleted_message",
            detail: { commentId, discordMessageId: row.discordMessageId },
            nowIso: this.ctx.nowIso()
          });
        } catch (delErr) {
          // DESIGN.md §3: Log residual risk when Discord copy cannot be reclaimed!
          this.ctx.store.appendAuditLog({
            action: "comment_retraction_residual_risk",
            actorType: "system",
            actorId: row.botRole,
            issueId,
            threadId,
            outcome: "failed_residual_risk",
            detail: {
              commentId,
              discordMessageId: row.discordMessageId,
              editError: editErr instanceof Error ? editErr.message : String(editErr),
              deleteError: delErr instanceof Error ? delErr.message : String(delErr)
            },
            nowIso: this.ctx.nowIso()
          });
          await this.requirePageScope(binding, sourceIssueId, "retract", commentId);
          await this.ctx.sendSafePaperclipAlert(
            threadId,
            `[系统摘要] 告警：原评论 \`${commentId}\` 已在 Paperclip 撤回，但无法回收 Discord 副本 \`${row.discordMessageId}\`，存在残留风险，请人工删除。`
          );
          // Record residual risk on delivery_receipts & prevent duplicate alerts on future rescans
          this.ctx.store.markOutboxRetracted(row.id, "failed_residual_risk", this.ctx.nowIso());
        }
      }
    }
  }

  private checkAndEnqueueEscalationNotice(
    binding: ThreadBinding,
    rootIssue: PaperclipIssue
  ): void {
    const state = rootIssue.executionState;
    if (!state) return;
    const maxRounds = rootIssue.executionPolicy?.maxReviewRounds ?? 3;
    const escalated =
      Boolean(state.escalatedToUserId) ||
      ((state.changesRequestedCount ?? 0) >= maxRounds &&
        state.currentParticipant?.type === "user");
    if (!escalated) return;

    const keySuffix =
      state.currentStageAttemptId ?? `round-${state.changesRequestedCount ?? maxRounds}`;
    const content = [
      `[系统摘要] **任务台 · 达到最大返工上限（${state.changesRequestedCount ?? maxRounds}/${maxRounds}）**`,
      `- 已停止自动返工并升级至人工处理（负责人：\`${state.escalatedToUserId ?? state.currentParticipant?.userId ?? rootIssue.responsibleUserId ?? "待核实"}\`）。`,
      `- 请人工复核历次审查意见后决定退回修改或终止。`
    ].join("\n");

    this.ctx.enqueueSystemSummaryNotice({
      threadId: binding.threadId,
      issueId: rootIssue.id,
      sourceIssueId: rootIssue.id,
      eventKey: `sys:escalation:${keySuffix}`,
      content,
      nowIso: this.ctx.nowIso()
    });
  }

  // ---------- Outbox Drain, A05 Reconciliation & A11 Per-Bot Isolation ----------

  // A full page proves only that older messages may still exist. Walk newest
  // first with Discord's exclusive before cursor. Never convert an inconclusive
  // probe into permission to resend. Allow for small differences in clocks.
  private async findDelivery(row: OutboxDeliveryRecord, authorId: string): Promise<string | null> {
    const earliest = Date.parse(row.createdAt) - 60_000;
    const limit = 100;
    let before: string | undefined;
    for (let page = 0; page < 10; page++) {
      const messages = await this.ctx.discord.listChannelMessages("paperclip", row.threadId, { before, limit });
      // Missing READ_MESSAGE_HISTORY can also look like an empty channel.
      if (!messages.length) throw new Error("Empty Discord history cannot verify delivery");
      for (const message of messages) {
        if (message.channelId !== row.threadId || !/^\d{17,20}$/.test(message.id) ||
            (before && BigInt(message.id) >= BigInt(before))) {
          throw new Error("Invalid Discord delivery history or stalled cursor");
        }
        if (message.author.id === authorId && !message.webhookId) {
          if (message.content === row.payloadText || message.content.trimEnd().endsWith(row.originMarker)) {
            return message.id;
          }
          if (!message.content && Date.parse(message.timestamp) >= earliest) {
            throw new Error("Discord did not expose the expected author's message content");
          }
        }
        before = message.id;
      }
      if (messages.length < limit || Date.parse(messages.at(-1)!.timestamp) < earliest) return null;
    }
    throw new Error("Discord history did not cover the send window");
  }

  private onlineRoles(): BotRole[] {
    return this.ctx.discord.getAllBotStatuses()
      .filter(bot => bot.enabled && bot.state === "online")
      .map(bot => bot.role);
  }

  async reconcileDeliveryUnknown(options: OutboxDrainOptions = {}): Promise<ReconcileSummary> {
    const summary: ReconcileSummary = {
      reconciledSent: 0,
      rescheduledRetry: 0,
      stillUnknownAlerted: 0,
      deadLettered: 0
    };
    const roles = this.onlineRoles().filter(role => !options.onlyBotRole || role === options.onlyBotRole);
    const unknowns = this.ctx.store.listOutboxByStatus("delivery_unknown", 100, roles);
    const maxAttempts = this.ctx.config.reliability.maxRetryAttempts ?? 5;

    for (const row of unknowns) {
      const botStatus = this.ctx.discord.getBotStatus(row.botRole);
      if (!botStatus.enabled || botStatus.state !== "online") {
        continue;
      }

      const owningBot = findBotByRole(this.ctx.config, row.botRole);
      if (!owningBot) continue;

      // R4-03 Gate 4a: Verify live scope BEFORE probing/retrying/alerting delivery_unknown row
      const rowScope = await this.verifyOutboxRowScope(row, "reconcile");
      if (rowScope.status !== "ok") {
        continue;
      }

      try {
        const matched = await this.findDelivery(row, owningBot.botUserId);
        if (!this.ctx.store.isCurrentOutboxAttempt(row)) continue;
        if (matched) {
          this.ctx.store.markOutboxSent(row.id, matched, this.ctx.nowIso());
          this.alertedUnknownOutboxIds.delete(row.id);
          this.ctx.store.appendAuditLog({
            action: "outbox_reconciled_found",
            actorType: "system",
            actorId: row.botRole,
            issueId: row.issueId,
            threadId: row.threadId,
            outcome: "marked_sent_no_duplicate",
            detail: { outboxId: row.id, discordMessageId: matched, marker: row.originMarker },
            nowIso: this.ctx.nowIso()
          });
          summary.reconciledSent += 1;
          continue;
        }

        // Probe succeeded and confirmed message is NOT in thread history
        if (row.attempts < maxAttempts) {
          this.ctx.store.markOutboxRetry(
            row.id,
            this.ctx.nowIso(),
            "reconciled_not_present_retrying",
            this.ctx.nowIso()
          );
          this.alertedUnknownOutboxIds.delete(row.id);
          summary.rescheduledRetry += 1;
        } else {
          this.ctx.store.markOutboxDeadLetter(
            row.id,
            `Exceeded max retry attempts (${maxAttempts}) after delivery_unknown`,
            this.ctx.nowIso()
          );
          summary.deadLettered += 1;
          await this.ctx.sendSafePaperclipAlert(
            row.threadId,
            `[系统摘要] 告警：出站消息 ${row.originMarker}（作者：${row.botRole}）重试次数耗尽，已进入死信队列，请人工核对。`
          );
        }
      } catch (probeErr) {
        if (!this.ctx.store.isCurrentOutboxAttempt(row)) continue;
        // Cannot verify thread history -> KEEP quarantined in delivery_unknown and alert!
        summary.stillUnknownAlerted += 1;
        if (!this.alertedUnknownOutboxIds.has(row.id)) {
          this.alertedUnknownOutboxIds.add(row.id);
          this.ctx.store.appendAuditLog({
            action: "outbox_delivery_unknown_alert",
            actorType: "system",
            actorId: row.botRole,
            issueId: row.issueId,
            threadId: row.threadId,
            outcome: "quarantined_alerted",
            detail: {
              outboxId: row.id,
              marker: row.originMarker,
              probeError: probeErr instanceof Error ? probeErr.message : String(probeErr)
            },
            nowIso: this.ctx.nowIso()
          });
          await this.ctx.sendSafePaperclipAlert(
            row.threadId,
            `[系统摘要] 告警：消息 ${row.originMarker}（作者：${row.botRole}）发送结果不明且无法核对讨论串历史，已暂停重发以防重复，请人工确认。`
          );
        }
      }
    }

    return summary;
  }

  async drainOutbox(limit = 50, options: OutboxDrainOptions = {}): Promise<OutboxDrainSummary> {
    const summary: OutboxDrainSummary = {
      sent: 0,
      retried: 0,
      deliveryUnknown: 0,
      deadLettered: 0,
      skippedBotOffline: 0,
      skippedOrderedBackpressure: 0
    };

    const nowIso = this.ctx.nowIso();
    const maxAttempts = this.ctx.config.reliability.maxRetryAttempts ?? 5;

    const online = this.onlineRoles();
    const batch = this.ctx.store.selectOutboxBatch(nowIso, limit, online, options.onlyBotRole);
    summary.skippedBotOffline = batch.skippedBotOffline;
    summary.skippedOrderedBackpressure = batch.skippedOrderedBackpressure;

    // A row can block its lane after selection (e.g. a send gets rate limited).
    const blocked = new Set<string>();
    for (const row of batch.pending) {
      const laneKey = `${row.threadId}:${row.botRole}`;
      if (blocked.has(laneKey)) {
        summary.skippedOrderedBackpressure += 1;
        continue;
      }

      // A11: Single bot disconnect pauses ONLY that bot's own outbox; NEVER impersonate with another bot!
      const botStatus = this.ctx.discord.getBotStatus(row.botRole);
      if (!botStatus.enabled || botStatus.state !== "online") {
        summary.skippedBotOffline += 1;
        blocked.add(laneKey);
        continue;
      }

      // R4-03 Gate 4b: Verify live root + source issue scope right BEFORE markOutboxInFlight / Discord send
      const rowScope = await this.verifyOutboxRowScope(row, "drain");
      if (rowScope.status === "quarantined") {
        continue;
      }
      if (rowScope.status === "unavailable") {
        if (!this.ctx.store.isCurrentOutboxAttempt(row)) continue;
        const nowTs = this.ctx.nowIso();
        this.ctx.store.markOutboxRetry(row.id, nowTs, `scope_unavailable:${rowScope.error}`, nowTs);
        blocked.add(laneKey);
        summary.retried += 1;
        continue;
      }

      const claimed = this.ctx.store.markOutboxInFlight(row.id, this.ctx.nowIso());
      if (!claimed) continue;

      try {
        const posted = await this.ctx.discord.postMessage(row.botRole, row.threadId, {
          content: row.payloadText
        });
        this.ctx.store.markOutboxSent(row.id, posted.id, this.ctx.nowIso());
        summary.sent += 1;
      } catch (err) {
        if (err instanceof DiscordApiError) {
          if (err.kind === "rate_limited") {
            const retryAfterMs = err.retryAfterMs ?? 1000;
            const nextRetryAt = new Date(this.ctx.nowMs() + retryAfterMs).toISOString();
            this.ctx.store.markOutboxRetry(row.id, nextRetryAt, err.message, this.ctx.nowIso());
            blocked.add(laneKey);
            summary.retried += 1;
            continue;
          }

          if (err.kind === "bot_unavailable") {
            this.ctx.store.markOutboxRetry(row.id, this.ctx.nowIso(), err.message, this.ctx.nowIso());
            blocked.add(laneKey);
            summary.skippedBotOffline += 1;
            continue;
          }

          if (err.kind === "ambiguous") {
            this.ctx.store.markOutboxDeliveryUnknown(row.id, err.message, this.ctx.nowIso());
            blocked.add(laneKey);
            summary.deliveryUnknown += 1;
            continue;
          }

          if (err.kind === "transient" && row.attempts + 1 < maxAttempts) {
            const backoffMs = Math.min(60000, 1000 * Math.pow(2, row.attempts));
            const nextRetryAt = new Date(this.ctx.nowMs() + backoffMs).toISOString();
            this.ctx.store.markOutboxRetry(row.id, nextRetryAt, err.message, this.ctx.nowIso());
            blocked.add(laneKey);
            summary.retried += 1;
            continue;
          }

          this.ctx.store.markOutboxDeadLetter(row.id, err.message, this.ctx.nowIso());
          summary.deadLettered += 1;
          await this.ctx.sendSafePaperclipAlert(
            row.threadId,
            `[系统摘要] 告警：消息 ${row.originMarker}（作者：${row.botRole}）投递失败并进入死信队列（${err.kind}）。`
          );
          continue;
        }

        // Unknown runtime exception during send -> treat conservatively as ambiguous (delivery_unknown)
        this.ctx.store.markOutboxDeliveryUnknown(
          row.id,
          err instanceof Error ? err.message : String(err),
          this.ctx.nowIso()
        );
        blocked.add(laneKey);
        summary.deliveryUnknown += 1;
      }
    }

    return summary;
  }
}

function isCommentNewerThanCursor(
  comment: PaperclipComment,
  cursor: IssueCursorRecord
): boolean {
  if (!cursor.lastCommentCreatedAt) {
    return comment.id !== cursor.lastCommentId;
  }
  const cmp = compareTimestamps(comment.createdAt, cursor.lastCommentCreatedAt);
  if (cmp > 0) return true;
  if (cmp < 0) return false;
  return Boolean(cursor.lastCommentId && comment.id > cursor.lastCommentId);
}
