import type {
  ActivePauseHold,
  CreateChildIssueInput,
  CreateIssueInput,
  CreateIssueResult,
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
  PostCommentInput,
  ResolvedReleaseTreeHoldResult,
  ResolvedTreeControlState,
  TreeControlRunOutcome,
  TreeControlState,
  TreeHoldReleasePolicy,
  TreeHoldResult,
  TreeHoldWakeFailure,
  WakeAgentOptions,
  WakeupReceipt
} from "./types.js";

const WAKEUP_SKIP_REASONS = new Set<string>([
  "wakeup_skipped",
  "task_required",
  "issue_execution_deferred",
  "execution_reconciliation_required",
  "issue_tree_hold_active",
  "issue_dependencies_blocked",
  "issue_state_guard_mismatch",
  "issue_continuation_pending"
]);

export function isHeartbeatRunConfirmedRunning(
  run: Pick<PaperclipHeartbeatRun, "status"> | null | undefined
): boolean {
  return run?.status === "running" || run?.status === "in_progress";
}

function parseReleasePolicy(raw: unknown): TreeHoldReleasePolicy | null {
  if (typeof raw === "string") {
    return raw;
  }
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.strategy === "string" && obj.strategy.trim().length > 0) {
      return {
        strategy: obj.strategy,
        note: typeof obj.note === "string" ? obj.note : null
      };
    }
  }
  return null;
}

function parseActivePauseHold(raw: unknown, fallbackIssueId: string): ActivePauseHold | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const holdId =
    typeof obj.holdId === "string" && obj.holdId.trim().length > 0
      ? obj.holdId.trim()
      : typeof obj.id === "string" && obj.id.trim().length > 0
        ? obj.id.trim()
        : null;
  if (!holdId) return null;

  const issueId =
    typeof obj.issueId === "string" && obj.issueId.trim().length > 0
      ? obj.issueId.trim()
      : fallbackIssueId;
  const rootIssueId =
    typeof obj.rootIssueId === "string" && obj.rootIssueId.trim().length > 0
      ? obj.rootIssueId.trim()
      : issueId;
  const mode =
    typeof obj.mode === "string" && obj.mode.trim().length > 0 ? obj.mode.trim() : "pause";
  const isRoot = typeof obj.isRoot === "boolean" ? obj.isRoot : rootIssueId === issueId;
  const reason = typeof obj.reason === "string" ? obj.reason : null;
  const releasePolicy = parseReleasePolicy(obj.releasePolicy);

  return {
    holdId,
    issueId,
    rootIssueId,
    mode,
    isRoot,
    reason,
    releasePolicy
  };
}

function parseWakeFailures(raw: unknown, fallbackIssueId: string): TreeHoldWakeFailure[] {
  if (!Array.isArray(raw)) return [];
  const out: TreeHoldWakeFailure[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const issueId =
      typeof obj.issueId === "string" && obj.issueId.trim().length > 0
        ? obj.issueId.trim()
        : fallbackIssueId;
    const error =
      typeof obj.error === "string" && obj.error.trim().length > 0
        ? obj.error
        : typeof obj.message === "string" && obj.message.trim().length > 0
          ? obj.message
          : "unknown_wake_failure";
    out.push({ issueId, error });
  }
  return out;
}

function buildWakeupRequestBody(
  issueId: string,
  options: WakeAgentOptions = {}
): Record<string, unknown> {
  const body: Record<string, unknown> = {
    source: options.source ?? "on_demand",
    triggerDetail: options.triggerDetail ?? "manual",
    reason: options.reason ?? "discord_dispatch",
    payload: {
      ...(options.payload ?? {}),
      issueId
    }
  };
  if (options.idempotencyKey) {
    body.idempotencyKey = options.idempotencyKey;
  }
  if (options.forceFreshSession !== undefined) {
    body.forceFreshSession = options.forceFreshSession;
  }
  return body;
}

function parseWakeupReceipt(params: {
  issueId: string;
  agentId: string;
  assigned: boolean;
  httpStatus: number;
  wakeData: Record<string, unknown> | undefined;
  issue?: PaperclipIssue;
}): WakeupReceipt {
  const { issueId, agentId, assigned, httpStatus, wakeData, issue } = params;
  const rawStatus = typeof wakeData?.status === "string" ? wakeData.status : null;
  const rawReason = typeof wakeData?.reason === "string" ? wakeData.reason : null;
  const runId =
    typeof wakeData?.id === "string" && wakeData.id.trim().length > 0
      ? wakeData.id.trim()
      : typeof wakeData?.runId === "string" && wakeData.runId.trim().length > 0
        ? wakeData.runId.trim()
        : null;
  const blockingRunId =
    typeof wakeData?.executionRunId === "string" && wakeData.executionRunId.trim().length > 0
      ? wakeData.executionRunId.trim()
      : null;
  const blockingAgentId =
    typeof wakeData?.executionAgentId === "string" && wakeData.executionAgentId.trim().length > 0
      ? wakeData.executionAgentId.trim()
      : null;

  const explicitlySkipped =
    rawStatus === "skipped" ||
    rawStatus === "deferred" ||
    rawStatus === "deferred_issue_execution" ||
    (rawReason !== null && WAKEUP_SKIP_REASONS.has(rawReason));

  const accepted =
    httpStatus >= 200 && httpStatus < 300 && !explicitlySkipped && runId !== null;
  const skipped = explicitlySkipped || (!accepted && httpStatus === 202);
  const skipReason = skipped
    ? (rawReason ?? (rawStatus === "skipped" ? "wakeup_skipped" : "unconfirmed_202_without_run_id"))
    : null;
  const woken = accepted && !skipped;

  return {
    issueId,
    agentId,
    requested: true,
    assigned,
    accepted,
    skipped,
    skipReason,
    // Never infer live running execution from wakeup request acceptance or HTTP 202.
    runningConfirmed: false,
    woken,
    runId: accepted ? runId : null,
    runStatus: accepted ? (rawStatus ?? "queued") : rawStatus,
    blockingRunId,
    blockingAgentId,
    httpStatus,
    wakeStatus: httpStatus,
    wakeReason: skipReason ?? rawReason ?? (accepted ? (rawStatus ?? "queued") : undefined),
    ...(issue ? { issue } : {})
  };
}

export class PaperclipApiError extends Error {
  public readonly status: number;
  public readonly errorCode?: string;
  public readonly body?: unknown;
  public readonly detail?: string;

  constructor(
    message: string,
    status: number,
    errorCode?: string,
    body?: unknown,
    detail?: string
  ) {
    super(message);
    this.name = "PaperclipApiError";
    this.status = status;
    this.errorCode = errorCode;
    this.body = body;
    this.detail = detail;
  }
}

export interface PaperclipIssueActivityRecord {
  id?: string;
  action: string;
  actorType?: string | null;
  actorId?: string | null;
  agentId?: string | null;
  runId?: string | null;
  createdAt: string;
  details?: Record<string, unknown> | null;
}

export function extractStaleReplyCursorLatestCommentId(
  err: PaperclipApiError
): string | null | undefined {
  const bodyObj =
    err.body && typeof err.body === "object" && !Array.isArray(err.body)
      ? (err.body as Record<string, unknown>)
      : undefined;
  const detailsObj =
    bodyObj?.details && typeof bodyObj.details === "object" && !Array.isArray(bodyObj.details)
      ? (bodyObj.details as Record<string, unknown>)
      : undefined;

  if (detailsObj && Object.prototype.hasOwnProperty.call(detailsObj, "latestCommentId")) {
    const val = detailsObj.latestCommentId;
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
  }
  if (bodyObj && Object.prototype.hasOwnProperty.call(bodyObj, "latestCommentId")) {
    const val = bodyObj.latestCommentId;
    return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
  }
  return undefined;
}

export function isStaleReplyCursorError(err: unknown): err is PaperclipApiError {
  if (!(err instanceof PaperclipApiError) || err.status !== 409) {
    return false;
  }
  if (err.errorCode === "stale_reply_cursor") {
    return true;
  }
  const bodyObj =
    err.body && typeof err.body === "object" && !Array.isArray(err.body)
      ? (err.body as Record<string, unknown>)
      : undefined;
  const detailsObj =
    bodyObj?.details && typeof bodyObj.details === "object" && !Array.isArray(bodyObj.details)
      ? (bodyObj.details as Record<string, unknown>)
      : undefined;
  return (
    bodyObj?.code === "stale_reply_cursor" ||
    detailsObj?.code === "stale_reply_cursor" ||
    detailsObj?.error === "stale_reply_cursor"
  );
}

export async function runWithStaleReplyCursorRetry(params: {
  initialCursor?: string | "none";
  maxAttempts?: number;
  postAttempt: (cursor: string | "none" | undefined) => Promise<PaperclipComment>;
  fetchLatestCommentId: () => Promise<string | null>;
}): Promise<PaperclipComment> {
  let cursor = params.initialCursor;
  const maxAttempts = Math.max(1, Math.floor(params.maxAttempts ?? 3));

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await params.postAttempt(cursor);
    } catch (err) {
      if (isStaleReplyCursorError(err) && attempt < maxAttempts) {
        const serverLatest = extractStaleReplyCursorLatestCommentId(err);
        if (typeof serverLatest === "string" && serverLatest.length > 0) {
          cursor = serverLatest;
        } else if (serverLatest === null) {
          cursor = "none";
        } else {
          const latestId = await params.fetchLatestCommentId();
          cursor = latestId ?? "none";
        }
        continue;
      }
      throw err;
    }
  }

  throw new PaperclipApiError(
    "Exhausted stale_reply_cursor retries while posting comment",
    409,
    "stale_reply_cursor"
  );
}

function unwrapBindingObject(
  data: Record<string, unknown> | null | undefined
): { root: Record<string, unknown>; binding: Record<string, unknown> } {
  const root = data && typeof data === "object" ? data : {};
  const binding =
    root.binding && typeof root.binding === "object" && !Array.isArray(root.binding)
      ? (root.binding as Record<string, unknown>)
      : root;
  return { root, binding };
}

export interface MuseConnectionSnapshot extends MuseBindingSnapshot {
  generation?: number;
  publicOrigin?: string | null;
  stopBindingRevision?: number;
}

export interface MuseDetectorEvidence {
  bindingId: string;
  generation: number;
  qualificationId: string | null;
  hookScript: string;
  detectorRemoved: true;
  observation: {
    method: "hooks.list";
    includeDisabled: true;
    hookId: string;
    outcome: "exact_hook_absent";
    observedAt: string;
    sha256: string;
  };
}

export interface PaperclipHttpClientOptions {
  baseUrl: string;
  boardToken: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class PaperclipHttpClient implements PaperclipApi {
  private readonly baseUrl: string;
  private readonly boardToken: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: PaperclipHttpClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.boardToken = options.boardToken.trim();
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = options.timeoutMs ?? 15000;
  }

  private async request<T>(
    method: string,
    path: string,
    options: {
      body?: unknown;
      bearerToken?: string;
      headers?: Record<string, string>;
      allow404?: boolean;
    } = {}
  ): Promise<{ status: number; data: T }> {
    const token = options.bearerToken ?? this.boardToken;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
          ...(options.body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...(options.headers ?? {})
        },
        body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        signal: controller.signal
      });

      const rawText = await res.text();
      let parsed: unknown = undefined;
      if (rawText.length > 0) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = { rawText };
        }
      }

      if (res.status === 404 && options.allow404) {
        return { status: 404, data: null as T };
      }

      if (!res.ok) {
        const errObj =
          parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : undefined;
        const detailsObj =
          errObj?.details && typeof errObj.details === "object" && !Array.isArray(errObj.details)
            ? (errObj.details as Record<string, unknown>)
            : undefined;
        const code =
          typeof errObj?.code === "string" && errObj.code.trim().length > 0
            ? errObj.code.trim()
            : typeof detailsObj?.code === "string" && detailsObj.code.trim().length > 0
              ? detailsObj.code.trim()
              : typeof detailsObj?.error === "string" && detailsObj.error.trim().length > 0
                ? detailsObj.error.trim()
                : typeof errObj?.error === "string" && errObj.error.trim().length > 0
                  ? errObj.error.trim()
                  : undefined;
        const detail =
          typeof errObj?.message === "string"
            ? errObj.message
            : typeof errObj?.error === "string" && errObj.error.trim() !== code
              ? errObj.error
              : typeof errObj?.rawText === "string"
                ? errObj.rawText
                : undefined;
        const msg = code
          ? `Paperclip API ${method} ${path} failed with HTTP ${res.status} (${code})`
          : `Paperclip API ${method} ${path} failed with HTTP ${res.status}`;
        throw new PaperclipApiError(msg, res.status, code, parsed, detail);
      }

      return { status: res.status, data: parsed as T };
    } finally {
      clearTimeout(timer);
    }
  }

  async createIssue(input: CreateIssueInput): Promise<CreateIssueResult> {
    const payload: Record<string, unknown> = {
      projectId: input.projectId,
      title: input.title,
      description: input.description,
      status: input.status,
      idempotencyKey: input.idempotencyKey
    };
    if (input.assigneeAgentId !== undefined) payload.assigneeAgentId = input.assigneeAgentId;
    if (input.parentId !== undefined) payload.parentId = input.parentId;
    if (input.executionPolicy !== undefined) payload.executionPolicy = input.executionPolicy;
    if (input.responsibleUserId !== undefined) payload.responsibleUserId = input.responsibleUserId;
    if (input.metadata !== undefined) payload.metadata = input.metadata;

    const { status, data } = await this.request<Record<string, unknown>>(
      "POST",
      `/api/companies/${encodeURIComponent(input.companyId)}/issues`,
      { body: payload }
    );

    const issue = (data.issue ?? data) as PaperclipIssue;
    return {
      issue,
      deduplicated: Boolean(data.deduplicated) || status === 200,
      deduplicationReason:
        typeof data.deduplicationReason === "string" ? data.deduplicationReason : undefined
    };
  }

  async createChildIssue(
    parentIssueId: string,
    input: CreateChildIssueInput
  ): Promise<CreateIssueResult & { assignmentWakeupExpected: boolean }> {
    const payload: Record<string, unknown> = {
      title: input.title
    };
    if (input.description !== undefined) payload.description = input.description;
    if (input.status !== undefined) payload.status = input.status;
    if (input.projectId !== undefined) payload.projectId = input.projectId;
    if (input.assigneeAgentId !== undefined) payload.assigneeAgentId = input.assigneeAgentId;
    if (input.responsibleUserId !== undefined) payload.responsibleUserId = input.responsibleUserId;
    if (input.executionPolicy !== undefined) payload.executionPolicy = input.executionPolicy;
    if (input.acceptanceCriteria !== undefined) payload.acceptanceCriteria = input.acceptanceCriteria;
    if (input.blockParentUntilDone !== undefined) {
      payload.blockParentUntilDone = input.blockParentUntilDone;
    }
    if (input.kvLabels !== undefined) payload.kvLabels = input.kvLabels;

    const { status, data } = await this.request<Record<string, unknown>>(
      "POST",
      `/api/issues/${encodeURIComponent(parentIssueId)}/children`,
      {
        body: payload,
        headers: input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : undefined
      }
    );

    const issue = (data.issue ?? data) as PaperclipIssue;
    return {
      issue,
      // The pinned /children route returns a flat 201 issue and schedules assignment
      // asynchronously. Wrapped create results do not imply native dispatch.
      assignmentWakeupExpected: status === 201 && !data.issue && issue.status === "todo" &&
        Boolean(issue.assigneeAgentId) && issue.assigneeAgentId === input.assigneeAgentId,
      deduplicated: Boolean(data.deduplicated) || status === 200,
      deduplicationReason:
        typeof data.deduplicationReason === "string" ? data.deduplicationReason : undefined
    };
  }

  async getIssue(issueId: string): Promise<PaperclipIssue> {
    const { data } = await this.request<Record<string, unknown>>(
      "GET",
      `/api/issues/${encodeURIComponent(issueId)}`
    );
    return (data.issue ?? data) as PaperclipIssue;
  }

  async listChildIssues(parentIssueId: string, companyId: string): Promise<PaperclipIssue[]> {
    const query = new URLSearchParams({ parentId: parentIssueId });
    const { data } = await this.request<PaperclipIssue[] | { issues?: PaperclipIssue[] }>(
      "GET",
      `/api/companies/${encodeURIComponent(companyId)}/issues?${query.toString()}`
    );
    if (Array.isArray(data)) return data;
    return Array.isArray(data?.issues) ? data.issues : [];
  }

  async promoteIssue(
    issueId: string,
    expectedStatusVersion: number | undefined,
    targetStatus: "todo" | "in_progress" = "todo"
  ): Promise<PaperclipIssue> {
    const payload: Record<string, unknown> = { status: targetStatus };
    if (expectedStatusVersion !== undefined) {
      payload.expectedStatusVersion = expectedStatusVersion;
    }
    const { data } = await this.request<Record<string, unknown>>(
      "PATCH",
      `/api/issues/${encodeURIComponent(issueId)}`,
      { body: payload }
    );
    return (data.issue ?? data) as PaperclipIssue;
  }

  async listComments(
    issueId: string,
    options: ListCommentsOptions = {}
  ): Promise<PaperclipComment[]> {
    const query = new URLSearchParams();
    query.set("order", options.order ?? "asc");
    query.set("limit", String(Math.min(Math.max(options.limit ?? 100, 1), 500)));
    // Explicitly omit afterCommentId on initial poll or recent-window rescan
    if (options.afterCommentId) {
      query.set("afterCommentId", options.afterCommentId);
    }
    const { data } = await this.request<PaperclipComment[] | { comments?: PaperclipComment[] }>(
      "GET",
      `/api/issues/${encodeURIComponent(issueId)}/comments?${query.toString()}`
    );
    if (Array.isArray(data)) return data;
    return Array.isArray(data?.comments) ? data.comments : [];
  }

  async postComment(issueId: string, input: PostCommentInput): Promise<PaperclipComment> {
    return runWithStaleReplyCursorRetry({
      initialCursor: input.afterCommentId,
      postAttempt: async (cursor) => {
        const payload: Record<string, unknown> = {
          body: input.body,
          idempotencyKey: input.idempotencyKey
        };
        if (cursor !== undefined) {
          payload.afterCommentId = cursor;
        }
        if (input.internal !== undefined) {
          payload.internal = input.internal;
        }
        if (input.labels !== undefined) {
          payload.labels = input.labels;
        }

        const { data } = await this.request<Record<string, unknown>>(
          "POST",
          `/api/issues/${encodeURIComponent(issueId)}/comments`,
          { body: payload }
        );
        return (data.comment ?? data) as PaperclipComment;
      },
      fetchLatestCommentId: async () => {
        const latestList = await this.listComments(issueId, { order: "desc", limit: 1 });
        return latestList[0]?.id ?? null;
      }
    });
  }

  async listIssueActivity(issueId: string): Promise<PaperclipIssueActivityRecord[] | null> {
    const { status, data } = await this.request<
      PaperclipIssueActivityRecord[] | { activity?: PaperclipIssueActivityRecord[]; items?: PaperclipIssueActivityRecord[] } | null
    >("GET", `/api/issues/${encodeURIComponent(issueId)}/activity`, { allow404: true });
    if (status === 404 || !data) return null;
    if (Array.isArray(data)) return data;
    if (Array.isArray(data.activity)) return data.activity;
    if (Array.isArray(data.items)) return data.items;
    return [];
  }

  async listActiveIssueRuns(issueId: string): Promise<PaperclipHeartbeatRun[] | null> {
    const { status, data } = await this.request<
      Array<Record<string, unknown>> | { runs?: Array<Record<string, unknown>> } | null
    >("GET", `/api/issues/${encodeURIComponent(issueId)}/runs`, { allow404: true });
    if (status === 404 || !data) return null;
    const rawList = Array.isArray(data) ? data : Array.isArray(data.runs) ? data.runs : [];
    const active: PaperclipHeartbeatRun[] = [];
    for (const runObj of rawList) {
      if (!runObj || typeof runObj !== "object") continue;
      const runStatus = typeof runObj.status === "string" ? runObj.status : "unknown";
      if (runStatus !== "queued" && runStatus !== "running" && runStatus !== "in_progress") {
        continue;
      }
      // v2026.1221.0 issue runs expose runId, unlike the heartbeat detail route.
      const rawId = runObj.runId ?? runObj.id;
      const id = typeof rawId === "string" ? rawId.trim() : "";
      if (!id) continue;
      active.push({
        id,
        companyId: typeof runObj.companyId === "string" ? runObj.companyId : undefined,
        agentId: typeof runObj.agentId === "string" ? runObj.agentId : "",
        issueId: typeof runObj.issueId === "string" ? runObj.issueId : issueId,
        status: runStatus,
        invocationSource:
          typeof runObj.invocationSource === "string" ? runObj.invocationSource : undefined,
        triggerDetail: typeof runObj.triggerDetail === "string" ? runObj.triggerDetail : null,
        startedAt: typeof runObj.startedAt === "string" ? runObj.startedAt : null,
        finishedAt: typeof runObj.finishedAt === "string" ? runObj.finishedAt : null,
        error: typeof runObj.error === "string" ? runObj.error : null,
        errorCode: typeof runObj.errorCode === "string" ? runObj.errorCode : null,
        createdAt: typeof runObj.createdAt === "string" ? runObj.createdAt : undefined,
        updatedAt: typeof runObj.updatedAt === "string" ? runObj.updatedAt : undefined
      });
    }
    return active;
  }

  async assignAndWake(
    issueId: string,
    agentId: string,
    options: WakeAgentOptions = {}
  ): Promise<WakeupReceipt> {
    const { data: issueData } = await this.request<Record<string, unknown>>(
      "PATCH",
      `/api/issues/${encodeURIComponent(issueId)}`,
      { body: { assigneeAgentId: agentId } }
    );
    const issue = (issueData.issue ?? issueData) as PaperclipIssue;

    const { status, data: wakeData } = await this.request<Record<string, unknown>>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/wakeup`,
      {
        body: buildWakeupRequestBody(issueId, options)
      }
    );

    return parseWakeupReceipt({
      issueId,
      agentId,
      assigned: true,
      httpStatus: status,
      wakeData,
      issue
    });
  }

  async wakeAgent(
    issueId: string,
    agentId: string,
    options: WakeAgentOptions = {}
  ): Promise<WakeupReceipt> {
    const { status, data: wakeData } = await this.request<Record<string, unknown>>(
      "POST",
      `/api/agents/${encodeURIComponent(agentId)}/wakeup`,
      {
        body: buildWakeupRequestBody(issueId, options)
      }
    );

    return parseWakeupReceipt({
      issueId,
      agentId,
      assigned: false,
      httpStatus: status,
      wakeData
    });
  }

  async getHeartbeatRun(runId: string): Promise<PaperclipHeartbeatRun | null> {
    const { status, data } = await this.request<Record<string, unknown> | null>(
      "GET",
      `/api/heartbeat-runs/${encodeURIComponent(runId)}`,
      { allow404: true }
    );
    if (status === 404 || !data) return null;
    const runObj = (data.run ?? data) as Record<string, unknown>;
    const id = typeof runObj.id === "string" && runObj.id.trim().length > 0 ? runObj.id : runId;
    return {
      id,
      companyId: typeof runObj.companyId === "string" ? runObj.companyId : undefined,
      agentId: typeof runObj.agentId === "string" ? runObj.agentId : "",
      issueId: typeof runObj.issueId === "string" ? runObj.issueId : null,
      status: typeof runObj.status === "string" ? runObj.status : "unknown",
      invocationSource:
        typeof runObj.invocationSource === "string" ? runObj.invocationSource : undefined,
      triggerDetail: typeof runObj.triggerDetail === "string" ? runObj.triggerDetail : null,
      startedAt: typeof runObj.startedAt === "string" ? runObj.startedAt : null,
      finishedAt: typeof runObj.finishedAt === "string" ? runObj.finishedAt : null,
      error: typeof runObj.error === "string" ? runObj.error : null,
      errorCode: typeof runObj.errorCode === "string" ? runObj.errorCode : null,
      createdAt: typeof runObj.createdAt === "string" ? runObj.createdAt : undefined,
      updatedAt: typeof runObj.updatedAt === "string" ? runObj.updatedAt : undefined
    };
  }

  async pauseIssueTree(issueId: string, reason?: string): Promise<TreeHoldResult> {
    const { data } = await this.request<Record<string, unknown>>(
      "POST",
      `/api/issues/${encodeURIComponent(issueId)}/tree-holds`,
      {
        body: {
          mode: "pause",
          reason: reason ?? "Paused via Discord /pause"
        }
      }
    );

    const holdObj = (data.hold ?? data) as Record<string, unknown>;
    const holdId = String(holdObj.id ?? holdObj.holdId ?? "");
    const previewObj =
      data.preview && typeof data.preview === "object"
        ? (data.preview as Record<string, unknown>)
        : undefined;
    const previewActiveRuns = Array.isArray(previewObj?.activeRuns)
      ? (previewObj.activeRuns as Array<Record<string, unknown>>)
      : [];

    const runs: TreeControlRunOutcome[] = Array.isArray(data.runs)
      ? (data.runs as TreeControlRunOutcome[])
      : previewActiveRuns
          .filter((r) => typeof r.id === "string" && r.id.length > 0)
          .map((r) => ({
            runId: String(r.id),
            issueId: typeof r.issueId === "string" ? r.issueId : undefined,
            agentId: typeof r.agentId === "string" ? r.agentId : undefined,
            status: "requested"
          }));

    const requestedRuns = Array.isArray(data.requestedRuns)
      ? data.requestedRuns.map(String)
      : runs.filter((r) => r.status === "requested").map((r) => r.runId);
    const confirmedStoppedRuns = Array.isArray(data.confirmedStoppedRuns)
      ? data.confirmedStoppedRuns.map(String)
      : runs
          .filter((r) => r.status === "confirmed" || r.status === "stopped" || r.status === "cancelled")
          .map((r) => r.runId);
    const unknownRuns = Array.isArray(data.unknownRuns)
      ? data.unknownRuns.map(String)
      : runs
          .filter(
            (r) =>
              r.status !== "requested" &&
              r.status !== "confirmed" &&
              r.status !== "stopped" &&
              r.status !== "cancelled"
          )
          .map((r) => r.runId);

    return {
      holdId,
      issueId,
      mode: "pause",
      status: String(holdObj.status ?? "active"),
      runs,
      requestedRuns,
      confirmedStoppedRuns,
      unknownRuns,
      raw: data
    };
  }

  async getTreeControlState(issueId: string): Promise<ResolvedTreeControlState> {
    const { data } = await this.request<Record<string, unknown>>(
      "GET",
      `/api/issues/${encodeURIComponent(issueId)}/tree-control/state`
    );

    const hasUpstreamActivePauseHoldKey =
      data !== null &&
      typeof data === "object" &&
      Object.prototype.hasOwnProperty.call(data, "activePauseHold");

    const executionBlocker =
      data?.executionBlocker && typeof data.executionBlocker === "object"
        ? (data.executionBlocker as TreeControlState["executionBlocker"])
        : null;
    const runnerHealth =
      data?.runnerHealth && typeof data.runnerHealth === "object"
        ? (data.runnerHealth as TreeControlState["runnerHealth"])
        : undefined;

    if (hasUpstreamActivePauseHoldKey) {
      const activePauseHold = parseActivePauseHold(data.activePauseHold, issueId);
      const activeHolds = Array.isArray(data.activeHolds)
        ? (data.activeHolds as Array<{ id: string; mode: string; status?: string }>)
        : activePauseHold
          ? [{ id: activePauseHold.holdId, mode: activePauseHold.mode, status: "active" }]
          : [];

      return {
        issueId,
        activePauseHold,
        paused: activePauseHold !== null,
        activeHoldId: activePauseHold?.holdId ?? null,
        holdRootIssueId: activePauseHold?.rootIssueId ?? null,
        isRootHold: activePauseHold ? activePauseHold.isRoot : null,
        activeHolds,
        executionBlocker,
        runnerHealth,
        raw: data
      };
    }

    // Legacy fallback only when upstream activePauseHold is absent from payload
    const activeHolds = Array.isArray(data?.activeHolds)
      ? (data.activeHolds as Array<{ id: string; mode: string; status?: string }>)
      : [];
    const activeHoldId =
      typeof data?.activeHoldId === "string" && data.activeHoldId.trim().length > 0
        ? data.activeHoldId.trim()
        : (activeHolds[0]?.id ?? null);
    const paused = Boolean(
      data?.paused ?? (activeHoldId !== null || activeHolds.some((h) => h.mode === "pause"))
    );

    return {
      issueId,
      activePauseHold: null,
      paused,
      activeHoldId,
      holdRootIssueId: paused ? issueId : null,
      isRootHold: paused ? true : null,
      activeHolds,
      executionBlocker,
      runnerHealth,
      raw: data
    };
  }

  async releaseIssueTreeHold(
    issueId: string,
    holdId: string,
    options: { wakeAgents?: boolean } = {}
  ): Promise<ResolvedReleaseTreeHoldResult> {
    const wakeRequested = options.wakeAgents ?? true;

    try {
      const { data } = await this.request<Record<string, unknown>>(
        "POST",
        `/api/issues/${encodeURIComponent(issueId)}/tree-holds/${encodeURIComponent(holdId)}/release`,
        {
          body: {
            metadata: {
              wakeAgents: wakeRequested
            }
          }
        }
      );

      const blockedByUncertainRun = Boolean(data?.blockedByUncertainRun ?? false);
      const responseStatus = typeof data?.status === "string" ? data.status : undefined;
      const released =
        !blockedByUncertainRun &&
        (responseStatus !== undefined
          ? responseStatus === "released"
          : data?.released !== undefined
            ? Boolean(data.released)
            : true);
      const wakeFailures = parseWakeFailures(data?.wakeFailures, issueId);
      const wokeAgents =
        released &&
        wakeRequested &&
        wakeFailures.length === 0 &&
        data?.wokeAgents !== false;

      return {
        released,
        holdId: typeof data?.id === "string" && data.id.trim().length > 0 ? data.id : holdId,
        status: responseStatus,
        wakeRequested,
        wokeAgents,
        wakeFailures,
        // Releasing a tree hold never proves an agent run is actively executing.
        runningConfirmed: false,
        blockedByUncertainRun,
        raw: data
      };
    } catch (err) {
      if (err instanceof PaperclipApiError && err.status === 409) {
        const bodyObj =
          err.body && typeof err.body === "object"
            ? (err.body as Record<string, unknown>)
            : undefined;
        const uncertainRunIds = Array.isArray(bodyObj?.uncertainRunIds)
          ? bodyObj.uncertainRunIds.map(String)
          : [];
        return {
          released: false,
          holdId,
          wakeRequested,
          wokeAgents: false,
          wakeFailures: [],
          runningConfirmed: false,
          blockedByUncertainRun: true,
          uncertainRunIds,
          errorCode: err.errorCode ?? "uncertain_run_state",
          manualGuidance:
            `远端运行状态未确认，禁止自动恢复。请在 Paperclip UI 核实旧运行已停止，或调用 POST /api/issues/${issueId}/recovery-actions/confirm-run-stopped 后再执行 /resume。`
        };
      }
      throw err;
    }
  }

  async submitHumanExecutionDecision(
    input: HumanExecutionDecisionInput
  ): Promise<PaperclipIssue> {
    const personalToken = input.humanPersonalToken.trim();
    if (!personalToken) {
      throw new PaperclipApiError(
        "Human personal credential is required for executionPolicy decision; never impersonate with bot/admin token",
        401,
        "missing_human_credential"
      );
    }
    if (personalToken === this.boardToken) {
      throw new PaperclipApiError(
        "Refused to submit human execution decision using shared board/admin token",
        403,
        "admin_impersonation_forbidden"
      );
    }
    if (!input.comment.trim()) {
      throw new PaperclipApiError(
        "Execution policy decision requires a non-empty comment",
        422,
        "comment_required"
      );
    }

    const { data } = await this.request<Record<string, unknown>>(
      "PATCH",
      `/api/issues/${encodeURIComponent(input.issueId)}`,
      {
        bearerToken: personalToken,
        body: {
          status: input.status,
          comment: input.comment,
          expectedExecutionStageId: input.expectedExecutionStageId,
          expectedExecutionStageAttemptId: input.expectedExecutionStageAttemptId
        }
      }
    );
    return (data.issue ?? data) as PaperclipIssue;
  }

  async getMuseBinding(companyId: string, agentId: string): Promise<MuseConnectionSnapshot | null> {
    const { status, data } = await this.request<Record<string, unknown> | null>(
      "GET",
      `/api/companies/${encodeURIComponent(companyId)}/agents/${encodeURIComponent(agentId)}/muse-binding`,
      { allow404: true }
    );
    if (status === 404 || !data || typeof data !== "object") return null;
    if (Object.prototype.hasOwnProperty.call(data, "binding") && data.binding == null) {
      return null;
    }
    const { binding: b } = unwrapBindingObject(data);
    const stop = (b.stop ?? {}) as Record<string, unknown>;
    // Explicit nulls from v2026.1221.0 override legacy fields.
    const receiver = "lastReceiverContactAt" in b ? b.lastReceiverContactAt : b.receiverContactAt;
    const reply = "lastVerifiedReplyAt" in b ? b.lastVerifiedReplyAt : b.verifiedReplyAt;
    return {
      generation: typeof b.generation === "number" ? b.generation : undefined,
      publicOrigin: typeof data.publicOrigin === "string" ? data.publicOrigin :
        ("publicOrigin" in data || "generation" in b ? null : undefined),
      stopBindingRevision: typeof stop.bindingRevision === "number" ? stop.bindingRevision : undefined,
      bindingId: typeof b.id === "string" ? b.id : typeof b.bindingId === "string" ? b.bindingId : undefined,
      agentId,
      companyId,
      status: data.enabled === false ? "disabled" : String(b.status ?? "unconfigured"),
      receiverContactAt: b.receiverDetected !== false && typeof receiver === "string" ? receiver : null,
      verifiedReplyAt: b.backgroundReplyVerified !== false && typeof reply === "string" ? reply : null,
      credentialState: typeof b.credentialState === "string" ? b.credentialState : null,
      revision: typeof b.revision === "number" ? b.revision : undefined,
      externalStopConfirmed: false,
      lastRevokedAt: typeof b.lastRevokedAt === "string" ? b.lastRevokedAt : null,
      stopAttestedAt: typeof b.stopAttestedAt === "string" ? b.stopAttestedAt : null,
      stopBoundary: stop.boundary && typeof stop.boundary === "object"
        ? JSON.stringify(stop.boundary) : typeof b.stopBoundary === "string" ? b.stopBoundary : null,
      detectorCleanupAttestedAt:
        typeof b.detectorCleanupAttestedAt === "string" ? b.detectorCleanupAttestedAt : null,
      detectorCleanupObservationSha256:
        typeof b.detectorCleanupObservationSha256 === "string"
          ? b.detectorCleanupObservationSha256
          : null
    };
  }

  async revokeMuseBinding(
    companyId: string,
    agentId: string,
    reason?: string
  ): Promise<MuseRevokeResult> {
    const current = await this.getMuseBinding(companyId, agentId);
    const identity = current?.generation !== undefined ? {
      bindingId: current.bindingId, generation: current.generation, expectedRevision: current.revision
    } : null;
    if (identity && (!identity.bindingId || !identity.generation || !identity.expectedRevision)) {
      throw new Error("Missing Muse binding identity");
    }
    const { data } = await this.request<Record<string, unknown> | undefined>(
      "POST",
      `/api/companies/${encodeURIComponent(companyId)}/agents/${encodeURIComponent(agentId)}/muse-binding/revoke`,
      { body: identity ?? { reason: reason ?? "Operator revoked Muse binding" } }
    );
    const { root: dataObj, binding: b } = unwrapBindingObject(data);
    // Paperclip v2026.1221.0 invariant: revoking OAuth NEVER proves remote Muse stopped
    return {
      revoked: true,
      bindingId: identity?.bindingId ?? (typeof b.id === "string" ? b.id : typeof b.bindingId === "string" ? b.bindingId : undefined),
      revision: typeof b.revision === "number" ? b.revision : undefined,
      externalStopConfirmed: false,
      cancelledRunIds: Array.isArray(dataObj.cancelledRunIds)
        ? dataObj.cancelledRunIds.map(String)
        : [],
      revokedAt:
        typeof dataObj.revokedAt === "string" ? dataObj.revokedAt : new Date().toISOString()
    };
  }

  async attestMuseStop(input: MuseAttestStopInput & { workerStopped?: true }): Promise<MuseBindingSnapshot> {
    const structured = input.stopBoundary.trim().startsWith("{");
    if (structured && input.workerStopped !== true) {
      throw new Error("Explicit workerStopped attestation required");
    }
    const boundary = structured ? JSON.parse(input.stopBoundary) : null;
    const { data } = await this.request<Record<string, unknown> | undefined>(
      "POST",
      `/api/companies/${encodeURIComponent(input.companyId)}/agents/${encodeURIComponent(input.agentId)}/muse-binding/attest-stop`,
      {
        body: structured ? {
          boundary, expectedRevision: input.expectedRevision, workerStopped: true
        } : {
          stopBoundary: input.stopBoundary,
          expectedRevision: input.expectedRevision,
          ...(input.note ? { note: input.note } : {})
        }
      }
    );
    const { binding: b } = unwrapBindingObject(data);
    return {
      bindingId: structured ? boundary.bindingId : typeof b.id === "string" ? b.id : undefined,
      agentId: input.agentId,
      companyId: input.companyId,
      status: String(b.status ?? "revoked"),
      revision: typeof b.revision === "number" ? b.revision : input.expectedRevision + 1,
      externalStopConfirmed: structured ? false : Boolean(b.externalStopConfirmed ?? true),
      stopAttestedAt:
        typeof b.stopAttestedAt === "string" ? b.stopAttestedAt : new Date().toISOString(),
      stopBoundary: typeof b.stopBoundary === "string" ? b.stopBoundary : input.stopBoundary
    };
  }

  async attestMuseDetectorCleanup(
    input: MuseAttestDetectorCleanupInput & { evidence?: MuseDetectorEvidence }
  ): Promise<MuseBindingSnapshot> {
    if (input.evidence && input.evidence.observation.sha256 !== input.observationSha256) {
      throw new Error("Muse detector observation digest mismatch");
    }
    const { data } = await this.request<Record<string, unknown> | undefined>(
      "POST",
      `/api/companies/${encodeURIComponent(input.companyId)}/agents/${encodeURIComponent(input.agentId)}/muse-binding/attest-detector-cleanup`,
      {
        body: input.evidence ? {
          ...input.evidence, expectedRevision: input.expectedRevision
        } : {
          observationSha256: input.observationSha256,
          expectedRevision: input.expectedRevision,
          ...(input.note ? { note: input.note } : {})
        }
      }
    );
    const { binding: b } = unwrapBindingObject(data);
    const evidence = b.evidence as Record<string, unknown> | undefined;
    return {
      bindingId: input.evidence?.bindingId ?? (typeof b.id === "string" ? b.id : undefined),
      agentId: input.agentId,
      companyId: input.companyId,
      status: String(b.status ?? "revoked"),
      revision: typeof b.revision === "number" ? b.revision : input.expectedRevision + 1,
      detectorCleanupAttestedAt:
        typeof evidence?.recordedAt === "string" ? evidence.recordedAt : typeof b.detectorCleanupAttestedAt === "string"
          ? b.detectorCleanupAttestedAt
          : new Date().toISOString(),
      detectorCleanupObservationSha256:
        typeof b.detectorCleanupObservationSha256 === "string"
          ? b.detectorCleanupObservationSha256
          : input.observationSha256
    };
  }
}
