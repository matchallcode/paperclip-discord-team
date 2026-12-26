import { PaperclipApiError } from "../../src/paperclip-client.js";
import type {
  ActivePauseHold,
  AssignAndWakeResult,
  CreateChildIssueInput,
  CreateIssueInput,
  CreateIssueResult,
  ExecutionPolicy,
  HumanExecutionDecisionInput,
  ListCommentsOptions,
  MuseAttestDetectorCleanupInput,
  MuseAttestStopInput,
  MuseBindingSnapshot,
  MuseRevokeResult,
  PaperclipApi,
  PaperclipComment,
  PaperclipHeartbeatRun,
  PaperclipIssue,
  PaperclipIssueAncestor,
  PaperclipRunStatus,
  PostCommentInput,
  ResolvedReleaseTreeHoldResult,
  ResolvedTreeControlState,
  TreeControlRunOutcome,
  TreeHoldReleasePolicy,
  TreeHoldResult,
  TreeHoldWakeFailure,
  WakeAgentOptions,
  WakeupReceipt
} from "../../src/types.js";
import { TEST_IDS } from "./fixtures.js";

export interface FakePaperclipOptions {
  boardToken?: string;
  humanTokens?: Record<string, string>; // personalToken -> paperclipUserId
  now?: () => Date;
  enforceStaleReplyCursor?: boolean;
}

export interface RecordedWakeupCall {
  issueId: string;
  agentId: string;
  reason?: string;
}

export interface RecordedPostCommentCall {
  issueId: string;
  input: PostCommentInput;
  outcome: "created" | "deduplicated" | "stale_409" | "paused_409";
}

export interface RecordedHumanDecision {
  issueId: string;
  status: "done" | "in_progress";
  comment: string;
  stageId: string;
  stageAttemptId: string;
  tokenUsed: string;
  paperclipUserId: string;
}

export interface PauseHoldFaultConfig {
  runs: TreeControlRunOutcome[];
  uncertainRunIds?: string[];
}

export interface RawTreeHoldWakeFailure {
  issueId: string;
  message?: string;
  error?: string;
}

export interface ConfiguredWakeupSkip {
  reason: string;
  issueId?: string | null;
  blockingRunId?: string | null;
  blockingAgentId?: string | null;
}

export interface ExternalPauseHoldConfig {
  holdId?: string;
  rootIssueId?: string;
  isRoot?: boolean;
  reason?: string | null;
  releasePolicy?: TreeHoldReleasePolicy | null;
  runs?: TreeControlRunOutcome[];
  uncertainRunIds?: string[];
}

/**
 * Realistic offline in-memory simulator of Paperclip v2026.1221.0 REST contracts,
 * matching verified upstream semantics and quirks (#16):
 * - Backlog creation + idempotencyKey dedupe + expectedStatusVersion 409
 * - executionPolicy maxReviewRounds=3 state machine (1st/2nd bounce, 3rd escalates iff human owner non-null)
 * - listComments keyset pagination + comment_anchor CTE missing-anchor silent [] quirk
 * - headless postComment idempotencyKey dedupe + 409 stale_reply_cursor + 409 on paused hold
 * - comment tombstones (deletedAt != null, body = "")
 * - subtasks with parentId/ancestors & injectable invalid fixtures
 * - tree-holds pause/state/release (409 uncertain runs + confirmRunStopped)
 * - Muse binding readiness/revoke (externalStopConfirmed: false)/attest-stop/attest-detector-cleanup
 */
export class FakePaperclipServer implements PaperclipApi {
  private readonly boardToken: string;
  private readonly humanTokens: Map<string, string>;
  private readonly nowFn: () => Date;

  private issueSeq = 0;
  private commentSeq = 0;
  private holdSeq = 0;
  private runSeq = 0;
  private stageAttemptSeq = 0;

  public readonly issues = new Map<string, PaperclipIssue>();
  public readonly commentsByIssue = new Map<string, PaperclipComment[]>();
  public readonly childFixturesByRoot = new Map<string, PaperclipIssue[]>();
  public readonly heartbeatRuns = new Map<string, PaperclipHeartbeatRun>();
  public readonly activeRunByIssue = new Map<string, PaperclipHeartbeatRun>();
  private readonly createIdempotency = new Map<string, string>();
  private readonly commentIdempotency = new Map<string, PaperclipComment>();

  private readonly activeHoldsByIssue = new Map<
    string,
    {
      holdId: string;
      issueId: string;
      rootIssueId: string;
      isRoot: boolean;
      reason: string | null;
      releasePolicy: TreeHoldReleasePolicy | null;
      runs: TreeControlRunOutcome[];
      uncertainRunIds: Set<string>;
    }
  >();
  private readonly pauseConfigByIssue = new Map<string, PauseHoldFaultConfig>();
  private readonly releaseWakeFailuresByIssue = new Map<string, RawTreeHoldWakeFailure[]>();
  private readonly runnerHealthByIssue = new Map<
    string,
    Record<string, { status: string; detail?: string }>
  >();
  private readonly museBindings = new Map<string, MuseBindingSnapshot>();

  // Fault injection switches
  public enforceStaleReplyCursor: boolean;
  public stripExecutionPolicyOnCreate = false;
  public nullifyHumanOwnerOnCreate = false;
  public overridePolicyMaxReviewRounds: number | undefined = undefined;
  public forceStatusVersionConflictOnce = false;
  public scrambleCommentsOrderOnce = false;
  public deferConcurrentExecutionOnSameIssue = false;
  public defaultWakeupRunStatus: PaperclipRunStatus = "queued";
  public readonly missingAnchorCommentIds = new Set<string>();
  public failNextWakeupForAgent = new Map<string, Error>();
  public nextWakeupSkipByAgent = new Map<string, ConfiguredWakeupSkip>();
  public listCommentsInterceptor:
    | ((issueId: string, options: ListCommentsOptions, callNumber: number) => void)
    | null = null;

  // Telemetry for assertions
  public readonly createIssueCalls: CreateIssueInput[] = [];
  public readonly childIssueCalls: Array<{
    parentIssueId: string;
    input: CreateChildIssueInput;
  }> = [];
  public readonly assigneePatchCalls: Array<{
    issueId: string;
    assigneeAgentId: string;
  }> = [];
  public readonly promoteCalls: Array<{
    issueId: string;
    expectedStatusVersion?: number;
    targetStatus: string;
  }> = [];
  public readonly wakeupCalls: RecordedWakeupCall[] = [];
  public readonly postCommentCalls: RecordedPostCommentCall[] = [];
  public readonly listCommentsCalls: Array<{ issueId: string; options?: ListCommentsOptions }> = [];
  public readonly humanDecisions: RecordedHumanDecision[] = [];
  public readonly httpRequests: Array<{
    method: string;
    url: string;
    authHeader: string | null;
    body?: unknown;
  }> = [];

  constructor(options: FakePaperclipOptions = {}) {
    this.boardToken = options.boardToken ?? TEST_IDS.boardToken;
    this.humanTokens = new Map<string, string>(
      Object.entries(
        options.humanTokens ?? {
          [TEST_IDS.humanOwnerPersonalToken]: TEST_IDS.ownerPaperclipUserId
        }
      )
    );
    this.nowFn = options.now ?? (() => new Date());
    this.enforceStaleReplyCursor = options.enforceStaleReplyCursor ?? true;
  }

  private nextIso(offsetMs = 0): string {
    return new Date(this.nowFn().getTime() + offsetMs).toISOString();
  }

  // ---------- Seed / Helper Controls for Tests ----------

  configurePauseRuns(issueId: string, config: PauseHoldFaultConfig): void {
    this.pauseConfigByIssue.set(issueId, config);
  }

  configureExternalPauseHold(issueId: string, config: ExternalPauseHoldConfig = {}): string {
    this.holdSeq += 1;
    const holdId = config.holdId ?? `hold-ext-${this.holdSeq}`;
    const rootIssueId = config.rootIssueId ?? issueId;
    const isRoot = config.isRoot ?? rootIssueId === issueId;
    const runs = (config.runs ?? []).map((r) => ({ ...r }));
    const uncertainRunIds = new Set<string>(
      config.uncertainRunIds ?? runs.filter((r) => r.status === "unknown").map((r) => r.runId)
    );
    const holdRecord = {
      holdId,
      issueId,
      rootIssueId,
      isRoot,
      reason: config.reason ?? null,
      releasePolicy: config.releasePolicy ?? null,
      runs,
      uncertainRunIds
    };
    this.activeHoldsByIssue.set(issueId, holdRecord);
    if (!isRoot && rootIssueId !== issueId && !this.activeHoldsByIssue.has(rootIssueId)) {
      this.activeHoldsByIssue.set(rootIssueId, {
        ...holdRecord,
        issueId: rootIssueId,
        isRoot: true,
        runs: runs.map((r) => ({ ...r })),
        uncertainRunIds: new Set(uncertainRunIds)
      });
    }
    return holdId;
  }

  configureReleaseWakeFailures(issueId: string, failures: RawTreeHoldWakeFailure[]): void {
    this.releaseWakeFailuresByIssue.set(
      issueId,
      failures.map((f) => ({ ...f }))
    );
  }

  configureNextWakeupSkip(agentId: string, skip: ConfiguredWakeupSkip): void {
    this.nextWakeupSkipByAgent.set(agentId, { ...skip });
  }

  setHeartbeatRunStatus(runId: string, status: PaperclipRunStatus): void {
    const run = this.heartbeatRuns.get(runId);
    if (!run) {
      throw new Error(`FakePaperclip: unknown runId ${runId}`);
    }
    run.status = status;
    if (status === "running" && !run.startedAt) {
      run.startedAt = this.nextIso();
    }
    if (status === "succeeded" || status === "failed" || status === "cancelled") {
      run.finishedAt = this.nextIso();
      if (run.issueId && this.activeRunByIssue.get(run.issueId)?.id === run.id) {
        this.activeRunByIssue.delete(run.issueId);
      }
    }
    run.updatedAt = this.nextIso();
  }

  setRunnerHealth(
    issueId: string,
    health: Record<string, { status: string; detail?: string }>
  ): void {
    this.runnerHealthByIssue.set(issueId, health);
  }

  confirmRunStopped(issueId: string, runId: string): void {
    const hold = this.activeHoldsByIssue.get(issueId);
    if (!hold) return;
    hold.uncertainRunIds.delete(runId);
    for (const r of hold.runs) {
      if (r.runId === runId) {
        r.status = "confirmed";
      }
    }
  }

  setMuseBinding(companyId: string, agentId: string, snapshot: MuseBindingSnapshot | null): void {
    const key = `${companyId}:${agentId}`;
    if (snapshot === null) {
      this.museBindings.delete(key);
    } else {
      this.museBindings.set(key, structuredClone(snapshot));
    }
  }

  addServerComment(
    issueId: string,
    input: {
      id?: string;
      body: string;
      authorAgentId?: string | null;
      authorUserId?: string | null;
      authorType?: string | null;
      noSync?: boolean | null;
      internal?: boolean | null;
      visibility?: string | null;
      kvLabels?: Record<string, string> | null;
      createdAt?: string;
      deletedAt?: string | null;
    }
  ): PaperclipComment {
    if (!this.issues.has(issueId)) {
      throw new Error(`FakePaperclip: unknown issueId ${issueId}`);
    }
    this.commentSeq += 1;
    const id = input.id ?? `00000000-0000-4000-9000-${String(this.commentSeq).padStart(12, "0")}`;
    const comment: PaperclipComment = {
      id,
      issueId,
      body: input.body,
      authorAgentId: input.authorAgentId ?? null,
      authorUserId: input.authorUserId ?? null,
      authorType:
        input.authorType ?? (input.authorAgentId ? "agent" : input.authorUserId ? "user" : "system"),
      noSync: input.noSync ?? (input.internal === true ? true : false),
      internal: input.internal ?? false,
      visibility: input.visibility ?? null,
      kvLabels: input.kvLabels ?? null,
      deletedAt: input.deletedAt ?? null,
      createdAt: input.createdAt ?? this.nextIso(this.commentSeq)
    };
    const list = this.commentsByIssue.get(issueId) ?? [];
    list.push(comment);
    this.commentsByIssue.set(issueId, list);
    return structuredClone(comment);
  }

  deleteServerComment(
    issueId: string,
    commentId: string,
    options: { hardDelete?: boolean; deletedByType?: string } = {}
  ): void {
    const list = this.commentsByIssue.get(issueId) ?? [];
    if (options.hardDelete) {
      this.commentsByIssue.set(
        issueId,
        list.filter((c) => c.id !== commentId)
      );
      return;
    }
    const found = list.find((c) => c.id === commentId);
    if (found) {
      found.deletedAt = this.nextIso();
      found.deletedByType = options.deletedByType ?? "agent";
      found.body = "";
    }
  }

  createSubtask(input: {
    rootIssueId: string;
    parentId?: string;
    companyId?: string;
    projectId?: string;
    title: string;
    assigneeAgentId?: string;
    ancestors?: PaperclipIssueAncestor[];
  }): PaperclipIssue {
    const root = this.issues.get(input.rootIssueId);
    if (!root) {
      throw new Error(`FakePaperclip: unknown rootIssueId ${input.rootIssueId}`);
    }
    this.issueSeq += 1;
    const id = `00000000-0000-4000-a000-${String(this.issueSeq).padStart(12, "0")}`;
    const parentId = input.parentId ?? input.rootIssueId;
    const ancestors: PaperclipIssueAncestor[] =
      input.ancestors ?? [
        {
          id: root.id,
          identifier: root.identifier,
          companyId: root.companyId,
          projectId: root.projectId ?? null,
          parentId: root.parentId ?? null
        }
      ];

    const issue: PaperclipIssue = {
      id,
      identifier: `PAP-${this.issueSeq}`,
      companyId: input.companyId ?? root.companyId,
      projectId: input.projectId ?? root.projectId ?? null,
      parentId,
      title: input.title,
      status: "in_progress",
      statusVersion: 1,
      assigneeAgentId: input.assigneeAgentId ?? null,
      ancestors,
      createdAt: this.nextIso(),
      updatedAt: this.nextIso()
    };

    this.issues.set(issue.id, issue);
    this.commentsByIssue.set(issue.id, []);
    const existingChildren = this.childFixturesByRoot.get(input.rootIssueId) ?? [];
    existingChildren.push(issue);
    this.childFixturesByRoot.set(input.rootIssueId, existingChildren);
    return structuredClone(issue);
  }

  injectRawChildFixture(rootIssueId: string, issue: PaperclipIssue): void {
    this.issues.set(issue.id, structuredClone(issue));
    if (!this.commentsByIssue.has(issue.id)) {
      this.commentsByIssue.set(issue.id, []);
    }
    const existing = this.childFixturesByRoot.get(rootIssueId) ?? [];
    existing.push(structuredClone(issue));
    this.childFixturesByRoot.set(rootIssueId, existing);
  }

  // ---------- A06 Execution Policy State Machine Transitions ----------

  submitDeveloperForReview(issueId: string, developerAgentId: string, commentBody: string): PaperclipIssue {
    const issue = this.issues.get(issueId);
    if (!issue) throw new Error(`Unknown issueId ${issueId}`);
    const reviewStage = issue.executionPolicy?.stages.find((s) => s.type === "review");
    if (!reviewStage) {
      throw new Error(`Issue ${issueId} has no review stage`);
    }
    const reviewer = reviewStage.participants[0];
    this.stageAttemptSeq += 1;
    issue.status = "in_review";
    issue.statusVersion = (issue.statusVersion ?? 1) + 1;
    issue.assigneeAgentId = reviewer?.agentId ?? null;
    issue.executionState = {
      ...(issue.executionState ?? {}),
      status: "pending",
      currentStageId: reviewStage.id ?? "stage-review-1",
      currentStageAttemptId: `attempt-${this.stageAttemptSeq}`,
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: reviewer ?? null,
      returnAssignee: { type: "agent", agentId: developerAgentId },
      changesRequestedCount: issue.executionState?.changesRequestedCount ?? 0,
      escalatedToUserId: issue.executionState?.escalatedToUserId ?? null
    };
    issue.updatedAt = this.nextIso();

    this.addServerComment(issueId, {
      body: commentBody,
      authorAgentId: developerAgentId
    });
    return structuredClone(issue);
  }

  submitReviewerDecision(
    issueId: string,
    reviewerAgentId: string,
    decision: "request_changes" | "approve",
    commentBody: string
  ): PaperclipIssue {
    const issue = this.issues.get(issueId);
    if (!issue) throw new Error(`Unknown issueId ${issueId}`);
    if (!issue.executionPolicy) {
      throw new Error(`Issue ${issueId} has no executionPolicy`);
    }

    this.addServerComment(issueId, {
      body: commentBody,
      authorAgentId: reviewerAgentId
    });

    const prevState = issue.executionState ?? {};
    const maxRounds = issue.executionPolicy.maxReviewRounds ?? 3;
    const returnDevId = prevState.returnAssignee?.agentId ?? null;

    if (decision === "request_changes") {
      const nextCount = (prevState.changesRequestedCount ?? 0) + 1;
      const humanOwner = issue.responsibleUserId ?? issue.createdByUserId ?? null;

      if (nextCount >= maxRounds && humanOwner) {
        // Exact Paperclip v2026.1221.0 behavior: 3rd rejection stays in_review & escalates to human owner!
        this.stageAttemptSeq += 1;
        issue.status = "in_review";
        issue.statusVersion = (issue.statusVersion ?? 1) + 1;
        issue.assigneeAgentId = null;
        issue.assigneeUserId = humanOwner;
        issue.executionState = {
          ...prevState,
          status: "escalated",
          currentStageAttemptId: `attempt-${this.stageAttemptSeq}`,
          currentParticipant: { type: "user", userId: humanOwner },
          changesRequestedCount: nextCount,
          escalatedToUserId: humanOwner
        };
      } else {
        // 1st & 2nd rejection (or null human owner quirk!) bounces back to developer
        issue.status = "in_progress";
        issue.statusVersion = (issue.statusVersion ?? 1) + 1;
        issue.assigneeAgentId = returnDevId;
        issue.executionState = {
          ...prevState,
          status: "changes_requested",
          currentParticipant: returnDevId ? { type: "agent", agentId: returnDevId } : null,
          changesRequestedCount: nextCount,
          escalatedToUserId: null
        };
      }
      issue.updatedAt = this.nextIso();
      return structuredClone(issue);
    }

    // Reviewer approved -> advance to human approval stage
    const approvalStage = issue.executionPolicy.stages.find((s) => s.type === "approval");
    this.stageAttemptSeq += 1;
    if (approvalStage) {
      const approver = approvalStage.participants[0] ?? null;
      issue.status = "in_review";
      issue.statusVersion = (issue.statusVersion ?? 1) + 1;
      issue.assigneeAgentId = null;
      issue.assigneeUserId = approver?.userId ?? null;
      issue.executionState = {
        ...prevState,
        status: "pending",
        currentStageId: approvalStage.id ?? "stage-approval-1",
        currentStageAttemptId: `attempt-${this.stageAttemptSeq}`,
        currentStageIndex: 1,
        currentStageType: "approval",
        currentParticipant: approver
      };
    } else {
      issue.status = "done";
      issue.statusVersion = (issue.statusVersion ?? 1) + 1;
    }
    issue.updatedAt = this.nextIso();
    return structuredClone(issue);
  }

  // ---------- PaperclipApi Implementation ----------

  async createIssue(input: CreateIssueInput): Promise<CreateIssueResult> {
    this.createIssueCalls.push(structuredClone(input));

    const existingId = this.createIdempotency.get(`${input.companyId}:${input.idempotencyKey}`);
    if (existingId && this.issues.has(existingId)) {
      return {
        issue: structuredClone(this.issues.get(existingId)!),
        deduplicated: true,
        deduplicationReason: "idempotency_key"
      };
    }

    this.issueSeq += 1;
    const id = `00000000-0000-4000-8000-${String(this.issueSeq).padStart(12, "0")}`;
    const identifier = `PAP-${this.issueSeq}`;

    let policy: ExecutionPolicy | null = null;
    if (!this.stripExecutionPolicyOnCreate && input.executionPolicy) {
      policy = {
        ...structuredClone(input.executionPolicy),
        maxReviewRounds:
          this.overridePolicyMaxReviewRounds ?? input.executionPolicy.maxReviewRounds,
        stages: input.executionPolicy.stages.map((s, idx) => ({
          ...structuredClone(s),
          id: s.id ?? `stage-${s.type}-${idx + 1}`
        }))
      };
    }

    const responsibleUserId = this.nullifyHumanOwnerOnCreate
      ? null
      : (input.responsibleUserId ?? null);

    const issue: PaperclipIssue = {
      id,
      identifier,
      companyId: input.companyId,
      projectId: input.projectId,
      parentId: input.parentId ?? null,
      title: input.title,
      description: input.description,
      status: input.status,
      statusVersion: 1,
      assigneeAgentId: input.assigneeAgentId ?? null,
      responsibleUserId,
      createdByUserId: this.nullifyHumanOwnerOnCreate ? null : responsibleUserId,
      executionPolicy: policy,
      executionState: policy
        ? {
            status: "idle",
            currentStageId: null,
            currentStageAttemptId: null,
            currentStageIndex: null,
            currentStageType: null,
            currentParticipant: null,
            changesRequestedCount: 0,
            escalatedToUserId: null
          }
        : null,
      ancestors: [],
      metadata: input.metadata ?? null,
      createdAt: this.nextIso(),
      updatedAt: this.nextIso()
    };

    this.issues.set(id, issue);
    this.commentsByIssue.set(id, []);
    this.createIdempotency.set(`${input.companyId}:${input.idempotencyKey}`, id);

    return {
      issue: structuredClone(issue),
      deduplicated: false
    };
  }

  async createChildIssue(
    parentIssueId: string,
    input: CreateChildIssueInput
  ): Promise<CreateIssueResult> {
    const parent = this.issues.get(parentIssueId);
    if (!parent) {
      throw new PaperclipApiError(`Parent issue ${parentIssueId} not found`, 404, "not_found");
    }

    this.childIssueCalls.push({ parentIssueId, input: structuredClone(input) });

    const idemKey = input.idempotencyKey ? `child:${parentIssueId}:${input.idempotencyKey}` : null;
    if (idemKey) {
      const existingId = this.createIdempotency.get(idemKey);
      if (existingId && this.issues.has(existingId)) {
        return {
          issue: structuredClone(this.issues.get(existingId)!),
          deduplicated: true,
          deduplicationReason: "idempotency_key"
        };
      }
    }

    this.issueSeq += 1;
    const id = `00000000-0000-4000-a100-${String(this.issueSeq).padStart(12, "0")}`;
    const identifier = `PAP-${this.issueSeq}`;
    const ancestors: PaperclipIssueAncestor[] = [
      {
        id: parent.id,
        identifier: parent.identifier,
        companyId: parent.companyId,
        projectId: parent.projectId ?? null,
        parentId: parent.parentId ?? null
      },
      ...(parent.ancestors ?? []).map((a) => ({ ...a }))
    ];

    const issue: PaperclipIssue = {
      id,
      identifier,
      companyId: parent.companyId,
      projectId: input.projectId ?? parent.projectId ?? null,
      parentId: parent.id,
      title: input.title,
      description: input.description ?? null,
      status: input.status ?? "todo",
      statusVersion: 1,
      assigneeAgentId: input.assigneeAgentId ?? null,
      responsibleUserId: input.responsibleUserId ?? parent.responsibleUserId ?? null,
      createdByUserId: parent.createdByUserId ?? null,
      executionPolicy: input.executionPolicy ? structuredClone(input.executionPolicy) : null,
      executionState: null,
      ancestors,
      metadata: input.kvLabels ? { kvLabels: { ...input.kvLabels } } : null,
      createdAt: this.nextIso(),
      updatedAt: this.nextIso()
    };

    this.issues.set(id, issue);
    this.commentsByIssue.set(id, []);
    const existingChildren = this.childFixturesByRoot.get(parentIssueId) ?? [];
    existingChildren.push(issue);
    this.childFixturesByRoot.set(parentIssueId, existingChildren);

    if (idemKey) {
      this.createIdempotency.set(idemKey, id);
    }

    return {
      issue: structuredClone(issue),
      deduplicated: false
    };
  }

  async getIssue(issueId: string): Promise<PaperclipIssue> {
    const issue = this.issues.get(issueId);
    if (!issue) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }
    return structuredClone(issue);
  }

  async listChildIssues(parentIssueId: string, companyId: string): Promise<PaperclipIssue[]> {
    const list = this.childFixturesByRoot.get(parentIssueId) ?? [];
    // Note: Intentionally return all registered fixtures (including injected cross-company ones if explicitly injected)
    // so coordinator's secondary validation is rigorously exercised!
    void companyId;
    return list.map((i) => structuredClone(this.issues.get(i.id) ?? i));
  }

  async promoteIssue(
    issueId: string,
    expectedStatusVersion: number | undefined,
    targetStatus: "todo" | "in_progress" = "todo"
  ): Promise<PaperclipIssue> {
    this.promoteCalls.push({ issueId, expectedStatusVersion, targetStatus });
    const issue = this.issues.get(issueId);
    if (!issue) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }

    if (this.forceStatusVersionConflictOnce) {
      this.forceStatusVersionConflictOnce = false;
      throw new PaperclipApiError(
        "Issue statusVersion changed concurrently",
        409,
        "issue_status_version_changed",
        { error: "issue_status_version_changed", currentStatusVersion: (issue.statusVersion ?? 1) + 1 }
      );
    }

    if (
      expectedStatusVersion !== undefined &&
      issue.statusVersion !== undefined &&
      expectedStatusVersion !== issue.statusVersion
    ) {
      throw new PaperclipApiError(
        `Expected statusVersion ${expectedStatusVersion}, actual ${issue.statusVersion}`,
        409,
        "issue_status_version_changed",
        { error: "issue_status_version_changed", currentStatusVersion: issue.statusVersion }
      );
    }

    issue.status = targetStatus;
    issue.statusVersion = (issue.statusVersion ?? 1) + 1;
    issue.updatedAt = this.nextIso();
    return structuredClone(issue);
  }

  async listComments(
    issueId: string,
    options: ListCommentsOptions = {}
  ): Promise<PaperclipComment[]> {
    this.listCommentsCalls.push({ issueId, options: { ...options } });
    if (this.listCommentsInterceptor) {
      this.listCommentsInterceptor(issueId, { ...options }, this.listCommentsCalls.length);
    }
    if (!this.issues.has(issueId)) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }

    const all = (this.commentsByIssue.get(issueId) ?? []).map((c) => structuredClone(c));
    all.sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });

    const order = options.order ?? "desc";
    const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);

    let filtered = all;
    if (options.afterCommentId) {
      // Exact verified Paperclip v2026.1221.0 CTE innerJoin quirk (#16):
      // missing/deleted anchor returns [] silently!
      if (this.missingAnchorCommentIds.has(options.afterCommentId)) {
        return [];
      }
      const anchor = all.find((c) => c.id === options.afterCommentId);
      if (!anchor) {
        return [];
      }
      filtered = all.filter(
        (c) =>
          c.createdAt > anchor.createdAt ||
          (c.createdAt === anchor.createdAt && c.id > anchor.id)
      );
    }

    let ordered = order === "asc" ? filtered : [...filtered].reverse();
    ordered = ordered.slice(0, limit);

    if (this.scrambleCommentsOrderOnce && ordered.length > 1) {
      this.scrambleCommentsOrderOnce = false;
      ordered = [...ordered].reverse();
    }

    return ordered;
  }

  async postComment(issueId: string, input: PostCommentInput): Promise<PaperclipComment> {
    if (!this.issues.has(issueId)) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }

    const dedupeKey = `${issueId}:${input.idempotencyKey}`;
    const existing = this.commentIdempotency.get(dedupeKey);
    if (existing) {
      this.postCommentCalls.push({ issueId, input: structuredClone(input), outcome: "deduplicated" });
      return structuredClone(existing);
    }

    // Active pause hold rejects board writes with 409 (#16)
    if (this.activeHoldsByIssue.has(issueId)) {
      this.postCommentCalls.push({ issueId, input: structuredClone(input), outcome: "paused_409" });
      throw new PaperclipApiError(
        "Issue is currently paused by an active tree-hold",
        409,
        "issue_paused"
      );
    }

    const existingList = this.commentsByIssue.get(issueId) ?? [];
    const sorted = [...existingList].sort((a, b) => {
      const cmp = a.createdAt.localeCompare(b.createdAt);
      return cmp !== 0 ? cmp : a.id.localeCompare(b.id);
    });
    const latest = sorted[sorted.length - 1];

    if (this.enforceStaleReplyCursor && input.afterCommentId !== undefined) {
      const expectedLatest = latest?.id ?? "none";
      if (input.afterCommentId !== expectedLatest) {
        this.postCommentCalls.push({ issueId, input: structuredClone(input), outcome: "stale_409" });
        throw new PaperclipApiError(
          `Stale reply cursor: provided ${input.afterCommentId}, latest is ${expectedLatest}`,
          409,
          "stale_reply_cursor",
          {
            error: "stale_reply_cursor",
            latestCommentId: latest?.id ?? null
          }
        );
      }
    }

    const created = this.addServerComment(issueId, {
      body: input.body,
      authorType: "user",
      internal: input.internal ?? false,
      noSync: input.internal === true,
      kvLabels: input.labels ?? null
    });
    this.commentIdempotency.set(dedupeKey, created);
    this.postCommentCalls.push({ issueId, input: structuredClone(input), outcome: "created" });
    return structuredClone(created);
  }

  async wakeAgent(
    issueId: string,
    agentId: string,
    options: WakeAgentOptions = {}
  ): Promise<WakeupReceipt> {
    const issue = this.issues.get(issueId);
    if (!issue) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }

    const injectedErr = this.failNextWakeupForAgent.get(agentId);
    if (injectedErr) {
      this.failNextWakeupForAgent.delete(agentId);
      throw injectedErr;
    }

    this.wakeupCalls.push({ issueId, agentId, reason: options.reason });

    const configuredSkip = this.nextWakeupSkipByAgent.get(agentId);
    if (configuredSkip) {
      this.nextWakeupSkipByAgent.delete(agentId);
      return {
        issueId,
        agentId,
        requested: true,
        assigned: false,
        accepted: false,
        skipped: true,
        skipReason: configuredSkip.reason,
        runningConfirmed: false,
        woken: false,
        runId: null,
        runStatus: "skipped",
        blockingRunId: configuredSkip.blockingRunId ?? null,
        blockingAgentId: configuredSkip.blockingAgentId ?? null,
        httpStatus: 202,
        wakeStatus: 202,
        wakeReason: configuredSkip.reason
      };
    }

    if (this.deferConcurrentExecutionOnSameIssue) {
      const activeRun = this.activeRunByIssue.get(issueId);
      if (
        activeRun &&
        activeRun.agentId !== agentId &&
        (activeRun.status === "queued" || activeRun.status === "running")
      ) {
        return {
          issueId,
          agentId,
          requested: true,
          assigned: false,
          accepted: false,
          skipped: true,
          skipReason: "issue_execution_deferred",
          runningConfirmed: false,
          woken: false,
          runId: null,
          runStatus: "skipped",
          blockingRunId: activeRun.id,
          blockingAgentId: activeRun.agentId,
          httpStatus: 202,
          wakeStatus: 202,
          wakeReason: "issue_execution_deferred"
        };
      }
    }

    this.runSeq += 1;
    const run: PaperclipHeartbeatRun = {
      id: `run-${this.runSeq}`,
      companyId: issue.companyId,
      agentId,
      issueId,
      status: this.defaultWakeupRunStatus,
      invocationSource: options.source ?? "on_demand",
      triggerDetail: options.triggerDetail ?? "manual",
      createdAt: this.nextIso(),
      updatedAt: this.nextIso()
    };
    this.heartbeatRuns.set(run.id, run);
    this.activeRunByIssue.set(issueId, run);

    return {
      issueId,
      agentId,
      requested: true,
      assigned: false,
      accepted: true,
      skipped: false,
      skipReason: null,
      runningConfirmed: false,
      woken: true,
      runId: run.id,
      runStatus: run.status,
      blockingRunId: null,
      blockingAgentId: null,
      httpStatus: 202,
      wakeStatus: 202,
      wakeReason: run.status
    };
  }

  async assignAndWake(
    issueId: string,
    agentId: string,
    options: WakeAgentOptions = {}
  ): Promise<AssignAndWakeResult> {
    const issue = this.issues.get(issueId);
    if (!issue) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }

    if (this.failNextWakeupForAgent.has(agentId)) {
      const injectedErr = this.failNextWakeupForAgent.get(agentId)!;
      this.failNextWakeupForAgent.delete(agentId);
      throw injectedErr;
    }

    issue.assigneeAgentId = agentId;
    issue.updatedAt = this.nextIso();
    this.assigneePatchCalls.push({ issueId, assigneeAgentId: agentId });

    const receipt = await this.wakeAgent(issueId, agentId, options);
    return {
      ...receipt,
      assigned: true,
      issue: structuredClone(issue)
    };
  }

  async getHeartbeatRun(runId: string): Promise<PaperclipHeartbeatRun | null> {
    const run = this.heartbeatRuns.get(runId);
    return run ? structuredClone(run) : null;
  }

  private resolveEffectivePauseHold(issueId: string): {
    activePauseHold: ActivePauseHold;
    uncertainRunIds: string[];
  } | null {
    const direct = this.activeHoldsByIssue.get(issueId);
    if (direct) {
      return {
        activePauseHold: {
          holdId: direct.holdId,
          issueId: direct.issueId,
          rootIssueId: direct.rootIssueId,
          mode: "pause",
          isRoot: direct.isRoot,
          reason: direct.reason,
          releasePolicy: direct.releasePolicy
        },
        uncertainRunIds: Array.from(direct.uncertainRunIds)
      };
    }

    const issue = this.issues.get(issueId);
    if (!issue) return null;

    const candidateAncestorIds: string[] = [];
    if (issue.parentId) candidateAncestorIds.push(issue.parentId);
    for (const anc of issue.ancestors ?? []) {
      if (!candidateAncestorIds.includes(anc.id)) {
        candidateAncestorIds.push(anc.id);
      }
    }

    for (const ancId of candidateAncestorIds) {
      const ancHold = this.activeHoldsByIssue.get(ancId);
      if (ancHold) {
        return {
          activePauseHold: {
            holdId: ancHold.holdId,
            issueId,
            rootIssueId: ancHold.rootIssueId,
            mode: "pause",
            isRoot: false,
            reason: ancHold.reason,
            releasePolicy: ancHold.releasePolicy
          },
          uncertainRunIds: Array.from(ancHold.uncertainRunIds)
        };
      }
    }

    return null;
  }

  async pauseIssueTree(issueId: string, reason?: string): Promise<TreeHoldResult> {
    if (!this.issues.has(issueId)) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }
    this.holdSeq += 1;
    const holdId = `hold-${this.holdSeq}`;
    const cfg = this.pauseConfigByIssue.get(issueId) ?? {
      runs: [
        { runId: `run-req-${this.holdSeq}`, issueId, status: "requested" },
        { runId: `run-conf-${this.holdSeq}`, issueId, status: "confirmed" }
      ],
      uncertainRunIds: []
    };

    const runs = cfg.runs.map((r) => ({ ...r }));
    const uncertain = new Set<string>(
      cfg.uncertainRunIds ?? runs.filter((r) => r.status === "unknown").map((r) => r.runId)
    );

    const existingInherited = this.resolveEffectivePauseHold(issueId);
    if (existingInherited && !existingInherited.activePauseHold.isRoot) {
      return {
        holdId: existingInherited.activePauseHold.holdId,
        issueId,
        mode: "pause",
        status: "active",
        runs,
        requestedRuns: runs.filter((r) => r.status === "requested").map((r) => r.runId),
        confirmedStoppedRuns: runs.filter((r) => r.status === "confirmed").map((r) => r.runId),
        unknownRuns: runs.filter((r) => r.status === "unknown").map((r) => r.runId)
      };
    }

    this.activeHoldsByIssue.set(issueId, {
      holdId,
      issueId,
      rootIssueId: issueId,
      isRoot: true,
      reason: reason ?? "Paused via Discord /pause",
      releasePolicy: null,
      runs,
      uncertainRunIds: uncertain
    });

    return {
      holdId,
      issueId,
      mode: "pause",
      status: "active",
      runs,
      requestedRuns: runs.filter((r) => r.status === "requested").map((r) => r.runId),
      confirmedStoppedRuns: runs.filter((r) => r.status === "confirmed").map((r) => r.runId),
      unknownRuns: runs.filter((r) => r.status === "unknown").map((r) => r.runId)
    };
  }

  async getTreeControlState(issueId: string): Promise<ResolvedTreeControlState> {
    if (!this.issues.has(issueId)) {
      throw new PaperclipApiError(`Issue ${issueId} not found`, 404, "not_found");
    }
    const resolved = this.resolveEffectivePauseHold(issueId);
    const activePauseHold = resolved?.activePauseHold ?? null;
    const uncertainIds = resolved?.uncertainRunIds ?? [];
    return {
      issueId,
      activePauseHold,
      paused: activePauseHold !== null,
      activeHoldId: activePauseHold?.holdId ?? null,
      holdRootIssueId: activePauseHold?.rootIssueId ?? null,
      isRootHold: activePauseHold ? activePauseHold.isRoot : null,
      activeHolds: activePauseHold
        ? [{ id: activePauseHold.holdId, mode: activePauseHold.mode, status: "active" }]
        : [],
      executionBlocker:
        uncertainIds.length > 0
          ? {
              code: "uncertain_run_state",
              reason: "Remote run stop has not been confirmed yet",
              uncertainRunIds: uncertainIds
            }
          : null,
      runnerHealth: this.runnerHealthByIssue.get(issueId)
    };
  }

  async releaseIssueTreeHold(
    issueId: string,
    holdId: string,
    options: { wakeAgents?: boolean } = {}
  ): Promise<ResolvedReleaseTreeHoldResult> {
    const hold = this.activeHoldsByIssue.get(issueId);
    const wakeRequested = options.wakeAgents ?? true;
    if (!hold || hold.holdId !== holdId) {
      throw new PaperclipApiError(`Active hold ${holdId} not found`, 404, "hold_not_found");
    }

    if (hold.uncertainRunIds.size > 0) {
      return {
        released: false,
        holdId,
        wakeRequested,
        wokeAgents: false,
        wakeFailures: [],
        runningConfirmed: false,
        blockedByUncertainRun: true,
        uncertainRunIds: Array.from(hold.uncertainRunIds),
        errorCode: "uncertain_run_state",
        manualGuidance: `请先核实旧运行已停止并调用 POST /api/issues/${issueId}/recovery-actions/confirm-run-stopped 后再执行 /resume。`
      };
    }

    // Clear this hold and any descendant cached entries pointing to the same holdId
    for (const [key, entry] of Array.from(this.activeHoldsByIssue.entries())) {
      if (entry.holdId === holdId) {
        this.activeHoldsByIssue.delete(key);
      }
    }

    const rawFailures = this.releaseWakeFailuresByIssue.get(issueId) ?? [];
    this.releaseWakeFailuresByIssue.delete(issueId);
    const wakeFailures: TreeHoldWakeFailure[] = rawFailures.map((f) => ({
      issueId: f.issueId,
      error: f.error ?? f.message ?? "unknown_wake_failure"
    }));
    const wokeAgents = wakeRequested && wakeFailures.length === 0;

    return {
      released: true,
      holdId,
      status: "released",
      wakeRequested,
      wokeAgents,
      wakeFailures,
      runningConfirmed: false,
      blockedByUncertainRun: false
    };
  }

  async submitHumanExecutionDecision(
    input: HumanExecutionDecisionInput
  ): Promise<PaperclipIssue> {
    const token = input.humanPersonalToken.trim();
    if (!token || token === this.boardToken) {
      throw new PaperclipApiError(
        "Human execution decision requires individual human token, never board/admin token",
        403,
        "admin_impersonation_forbidden"
      );
    }
    const paperclipUserId = this.humanTokens.get(token);
    if (!paperclipUserId) {
      throw new PaperclipApiError("Invalid human personal token", 401, "unauthorized");
    }
    if (!input.comment.trim()) {
      throw new PaperclipApiError("Comment required for executionPolicy decision", 422, "comment_required");
    }

    const issue = this.issues.get(input.issueId);
    if (!issue) {
      throw new PaperclipApiError(`Issue ${input.issueId} not found`, 404, "not_found");
    }
    if (
      issue.executionState?.currentStageId !== input.expectedExecutionStageId ||
      issue.executionState?.currentStageAttemptId !== input.expectedExecutionStageAttemptId
    ) {
      throw new PaperclipApiError(
        "Execution stage or attempt changed",
        409,
        "execution_stage_mismatch"
      );
    }

    issue.status = input.status;
    issue.statusVersion = (issue.statusVersion ?? 1) + 1;
    issue.executionState = {
      ...(issue.executionState ?? {}),
      status: input.status === "done" ? "approved" : "changes_requested",
      currentStageId: null,
      currentStageAttemptId: null
    };
    issue.updatedAt = this.nextIso();

    this.addServerComment(issue.id, {
      body: input.comment,
      authorUserId: paperclipUserId,
      authorType: "user"
    });

    this.humanDecisions.push({
      issueId: input.issueId,
      status: input.status,
      comment: input.comment,
      stageId: input.expectedExecutionStageId,
      stageAttemptId: input.expectedExecutionStageAttemptId,
      tokenUsed: token,
      paperclipUserId
    });

    return structuredClone(issue);
  }

  async getMuseBinding(companyId: string, agentId: string): Promise<MuseBindingSnapshot | null> {
    const snap = this.museBindings.get(`${companyId}:${agentId}`);
    return snap ? structuredClone(snap) : null;
  }

  async revokeMuseBinding(
    companyId: string,
    agentId: string,
    _reason?: string
  ): Promise<MuseRevokeResult> {
    const key = `${companyId}:${agentId}`;
    const existing = this.museBindings.get(key);
    const nextRevision = (existing?.revision ?? 1) + 1;
    const revokedAt = this.nextIso();

    this.museBindings.set(key, {
      ...(existing ?? {
        bindingId: `muse-bind-${agentId}`,
        agentId,
        companyId
      }),
      status: "revoked",
      credentialState: "revoked",
      revision: nextRevision,
      externalStopConfirmed: false,
      lastRevokedAt: revokedAt
    });

    return {
      revoked: true,
      bindingId: existing?.bindingId ?? `muse-bind-${agentId}`,
      revision: nextRevision,
      externalStopConfirmed: false,
      cancelledRunIds: ["muse-run-1"],
      revokedAt
    };
  }

  async attestMuseStop(input: MuseAttestStopInput): Promise<MuseBindingSnapshot> {
    const key = `${input.companyId}:${input.agentId}`;
    const existing = this.museBindings.get(key);
    if (!existing) {
      throw new PaperclipApiError("Muse binding not found", 404, "not_found");
    }
    if (existing.revision !== undefined && existing.revision !== input.expectedRevision) {
      throw new PaperclipApiError("Revision mismatch", 409, "revision_mismatch");
    }
    const updated: MuseBindingSnapshot = {
      ...existing,
      revision: (existing.revision ?? input.expectedRevision) + 1,
      externalStopConfirmed: true,
      stopAttestedAt: this.nextIso(),
      stopBoundary: input.stopBoundary
    };
    this.museBindings.set(key, updated);
    return structuredClone(updated);
  }

  async attestMuseDetectorCleanup(
    input: MuseAttestDetectorCleanupInput
  ): Promise<MuseBindingSnapshot> {
    const key = `${input.companyId}:${input.agentId}`;
    const existing = this.museBindings.get(key);
    if (!existing) {
      throw new PaperclipApiError("Muse binding not found", 404, "not_found");
    }
    if (existing.revision !== undefined && existing.revision !== input.expectedRevision) {
      throw new PaperclipApiError("Revision mismatch", 409, "revision_mismatch");
    }
    const updated: MuseBindingSnapshot = {
      ...existing,
      revision: (existing.revision ?? input.expectedRevision) + 1,
      detectorCleanupAttestedAt: this.nextIso(),
      detectorCleanupObservationSha256: input.observationSha256
    };
    this.museBindings.set(key, updated);
    return structuredClone(updated);
  }

  // ---------- HTTP-level Mock Fetch Handler for PaperclipHttpClient Contract Tests ----------

  createFetchHandler(): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const parsed = new URL(urlStr);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const authHeader = headers.get("authorization");
      const rawBody = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;

      this.httpRequests.push({ method, url: urlStr, authHeader, body: rawBody });

      const jsonRes = (status: number, data: unknown): Response =>
        new Response(JSON.stringify(data), {
          status,
          headers: { "content-type": "application/json" }
        });

      const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";

      try {
        // POST /api/companies/:companyId/issues
        const createIssueMatch = parsed.pathname.match(/^\/api\/companies\/([^/]+)\/issues$/);
        if (method === "POST" && createIssueMatch) {
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          const companyId = decodeURIComponent(createIssueMatch[1]!);
          const res = await this.createIssue({ ...(rawBody as CreateIssueInput), companyId });
          return jsonRes(res.deduplicated ? 200 : 201, res);
        }

        // GET /api/companies/:companyId/issues?parentId=...
        if (method === "GET" && createIssueMatch) {
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          const companyId = decodeURIComponent(createIssueMatch[1]!);
          const parentId = parsed.searchParams.get("parentId") ?? "";
          const children = await this.listChildIssues(parentId, companyId);
          return jsonRes(200, children);
        }

        // POST /api/issues/:id/children
        const childIssueMatch = parsed.pathname.match(/^\/api\/issues\/([^/]+)\/children$/);
        if (method === "POST" && childIssueMatch) {
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          const parentIssueId = decodeURIComponent(childIssueMatch[1]!);
          const idemHeader = headers.get("idempotency-key") ?? undefined;
          const body = (rawBody ?? {}) as CreateChildIssueInput;
          const res = await this.createChildIssue(parentIssueId, {
            ...body,
            ...(idemHeader && !body.idempotencyKey ? { idempotencyKey: idemHeader } : {})
          });
          return jsonRes(res.deduplicated ? 200 : 201, res);
        }

        // GET /api/heartbeat-runs/:runId
        const runMatch = parsed.pathname.match(/^\/api\/heartbeat-runs\/([^/]+)$/);
        if (method === "GET" && runMatch) {
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          const runId = decodeURIComponent(runMatch[1]!);
          const run = await this.getHeartbeatRun(runId);
          if (!run) return jsonRes(404, { error: "not_found" });
          return jsonRes(200, run);
        }

        // GET /api/issues/:id
        const issueMatch = parsed.pathname.match(/^\/api\/issues\/([^/]+)$/);
        if (method === "GET" && issueMatch) {
          const issue = await this.getIssue(decodeURIComponent(issueMatch[1]!));
          return jsonRes(200, issue);
        }

        // PATCH /api/issues/:id (promote OR assign OR human execution decision)
        if (method === "PATCH" && issueMatch) {
          const issueId = decodeURIComponent(issueMatch[1]!);
          const body = rawBody as Record<string, unknown>;
          if (body.expectedExecutionStageId) {
            const updated = await this.submitHumanExecutionDecision({
              issueId,
              status: body.status as "done" | "in_progress",
              comment: String(body.comment ?? ""),
              expectedExecutionStageId: String(body.expectedExecutionStageId),
              expectedExecutionStageAttemptId: String(body.expectedExecutionStageAttemptId ?? ""),
              humanPersonalToken: bearer
            });
            return jsonRes(200, updated);
          }
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          if (body.assigneeAgentId && !body.status) {
            const issue = this.issues.get(issueId);
            if (!issue) return jsonRes(404, { error: "not_found" });
            issue.assigneeAgentId = String(body.assigneeAgentId);
            this.assigneePatchCalls.push({ issueId, assigneeAgentId: String(body.assigneeAgentId) });
            return jsonRes(200, structuredClone(issue));
          }
          const promoted = await this.promoteIssue(
            issueId,
            typeof body.expectedStatusVersion === "number" ? body.expectedStatusVersion : undefined,
            (body.status as "todo" | "in_progress") ?? "todo"
          );
          return jsonRes(200, promoted);
        }

        // GET /api/issues/:id/comments
        const commentsMatch = parsed.pathname.match(/^\/api\/issues\/([^/]+)\/comments$/);
        if (method === "GET" && commentsMatch) {
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          const issueId = decodeURIComponent(commentsMatch[1]!);
          const afterCommentId = parsed.searchParams.get("afterCommentId") ?? undefined;
          const order = (parsed.searchParams.get("order") as "asc" | "desc") ?? undefined;
          const limitStr = parsed.searchParams.get("limit");
          const comments = await this.listComments(issueId, {
            afterCommentId,
            order,
            limit: limitStr ? Number(limitStr) : undefined
          });
          return jsonRes(200, comments);
        }

        // POST /api/issues/:id/comments
        if (method === "POST" && commentsMatch) {
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          const issueId = decodeURIComponent(commentsMatch[1]!);
          const created = await this.postComment(issueId, rawBody as PostCommentInput);
          return jsonRes(201, created);
        }

        // POST /api/agents/:id/wakeup (real Paperclip v2026.1221.0 contract: payload.issueId only!)
        const wakeMatch = parsed.pathname.match(/^\/api\/agents\/([^/]+)\/wakeup$/);
        if (method === "POST" && wakeMatch) {
          if (bearer !== this.boardToken) return jsonRes(401, { error: "unauthorized" });
          const agentId = decodeURIComponent(wakeMatch[1]!);
          const body = (rawBody ?? {}) as {
            source?: WakeAgentOptions["source"];
            triggerDetail?: WakeAgentOptions["triggerDetail"];
            reason?: string;
            payload?: Record<string, unknown>;
            idempotencyKey?: string;
            forceFreshSession?: boolean;
          };
          const payloadObj =
            body.payload && typeof body.payload === "object" && !Array.isArray(body.payload)
              ? body.payload
              : undefined;
          const issueId =
            typeof payloadObj?.issueId === "string" && payloadObj.issueId.trim().length > 0
              ? payloadObj.issueId.trim()
              : undefined;
          if (!issueId) {
            return jsonRes(202, {
              status: "skipped",
              reason: "task_required",
              issueId: null,
              executionRunId: null
            });
          }
          const receipt = await this.wakeAgent(issueId, agentId, {
            source: body.source,
            triggerDetail: body.triggerDetail,
            reason: body.reason,
            payload: payloadObj,
            idempotencyKey: body.idempotencyKey,
            forceFreshSession: body.forceFreshSession
          });
          if (receipt.skipped || !receipt.accepted || !receipt.runId) {
            return jsonRes(202, {
              status: "skipped",
              reason: receipt.skipReason ?? "wakeup_skipped",
              issueId: receipt.blockingRunId ? issueId : null,
              executionRunId: receipt.blockingRunId ?? null,
              ...(receipt.blockingAgentId ? { executionAgentId: receipt.blockingAgentId } : {})
            });
          }
          const run = this.heartbeatRuns.get(receipt.runId);
          return jsonRes(
            202,
            run ?? {
              id: receipt.runId,
              status: receipt.runStatus ?? "queued",
              agentId,
              issueId
            }
          );
        }

        // POST /api/issues/:id/tree-holds
        const holdsMatch = parsed.pathname.match(/^\/api\/issues\/([^/]+)\/tree-holds$/);
        if (method === "POST" && holdsMatch) {
          const issueId = decodeURIComponent(holdsMatch[1]!);
          const res = await this.pauseIssueTree(issueId, (rawBody as { reason?: string })?.reason);
          return jsonRes(201, res);
        }

        // GET /api/issues/:id/tree-control/state (real v2026.1221.0 activePauseHold contract)
        const treeStateMatch = parsed.pathname.match(/^\/api\/issues\/([^/]+)\/tree-control\/state$/);
        if (method === "GET" && treeStateMatch) {
          const state = await this.getTreeControlState(decodeURIComponent(treeStateMatch[1]!));
          return jsonRes(200, {
            activePauseHold: state.activePauseHold,
            ...(state.executionBlocker ? { executionBlocker: state.executionBlocker } : {}),
            ...(state.runnerHealth ? { runnerHealth: state.runnerHealth } : {})
          });
        }

        // POST /api/issues/:id/tree-holds/:holdId/release (real v2026.1221.0 release + wakeFailures contract)
        const releaseMatch = parsed.pathname.match(
          /^\/api\/issues\/([^/]+)\/tree-holds\/([^/]+)\/release$/
        );
        if (method === "POST" && releaseMatch) {
          const issueId = decodeURIComponent(releaseMatch[1]!);
          const holdId = decodeURIComponent(releaseMatch[2]!);
          const rawWakeFailures = this.releaseWakeFailuresByIssue.get(issueId)?.map((f) => ({ ...f }));
          const res = await this.releaseIssueTreeHold(issueId, holdId, {
            wakeAgents: Boolean(
              (rawBody as { metadata?: { wakeAgents?: boolean } })?.metadata?.wakeAgents ?? true
            )
          });
          if (res.blockedByUncertainRun) {
            return jsonRes(409, {
              error: res.errorCode ?? "uncertain_run_state",
              uncertainRunIds: res.uncertainRunIds ?? []
            });
          }
          return jsonRes(200, {
            id: res.holdId,
            status: "released",
            ...(rawWakeFailures && rawWakeFailures.length > 0
              ? { wakeFailures: rawWakeFailures }
              : {})
          });
        }

        // Muse endpoints
        const museBaseMatch = parsed.pathname.match(
          /^\/api\/companies\/([^/]+)\/agents\/([^/]+)\/muse-binding(?:\/(revoke|attest-stop|attest-detector-cleanup))?$/
        );
        if (museBaseMatch) {
          const companyId = decodeURIComponent(museBaseMatch[1]!);
          const agentId = decodeURIComponent(museBaseMatch[2]!);
          const action = museBaseMatch[3];
          if (method === "GET" && !action) {
            const snap = await this.getMuseBinding(companyId, agentId);
            if (!snap) return jsonRes(404, { error: "not_found" });
            return jsonRes(200, snap);
          }
          if (method === "POST" && action === "revoke") {
            const res = await this.revokeMuseBinding(companyId, agentId);
            return jsonRes(200, res);
          }
          if (method === "POST" && action === "attest-stop") {
            const body = rawBody as { stopBoundary: string; expectedRevision: number; note?: string };
            const res = await this.attestMuseStop({ companyId, agentId, ...body });
            return jsonRes(200, res);
          }
          if (method === "POST" && action === "attest-detector-cleanup") {
            const body = rawBody as {
              observationSha256: string;
              expectedRevision: number;
              note?: string;
            };
            const res = await this.attestMuseDetectorCleanup({ companyId, agentId, ...body });
            return jsonRes(200, res);
          }
        }

        return jsonRes(404, { error: "route_not_found", path: parsed.pathname });
      } catch (err) {
        if (err instanceof PaperclipApiError) {
          return jsonRes(err.status, err.body ?? { error: err.errorCode, message: err.message });
        }
        return jsonRes(500, { error: "internal_error", message: String(err) });
      }
    }) as typeof fetch;
  }
}
