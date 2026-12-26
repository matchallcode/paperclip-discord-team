import { DiscordApiError } from "./discord-client.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { findBotByAgentId, isBotEnabled, isSafeAlias } from "./config.js";
import { PaperclipApiError } from "./paperclip-client.js";
import {
  type ApprovalCardResult,
  type ApprovalWorkflowContract,
  type BotReconnectSummary,
  type CoordinatorContext,
  type DiscussAgentComment,
  type DiscussDispatchDrainSummary,
  FORBIDDEN_INPUT_PATTERNS,
  GIT_SHA_RE,
  type InteractionHandleResult,
  type ParticipantDispatchResult,
  type PostApprovalCardParams,
  type ReconcileApprovalStageResult
} from "./coordinator-context.js";
import {
  formatPublicBackendError,
  formatSafeInternalError,
  redactText
} from "./redaction.js";
import type {
  ActivePauseHold,
  ApprovalAction,
  BotRole,
  DiscordActionRowComponent,
  DiscordComponentInteraction,
  DiscordInteraction,
  DiscordInteractionResponse,
  DiscordSlashCommandInteraction,
  DiscussRoundDispatchRecord,
  ExecutionPolicy,
  FrozenSlashTaskIdentity,
  PaperclipIssue,
  ProjectConfig,
  SlashTaskRecoveryPayload,
  TaskMode,
  ThreadBinding,
  TreeControlState
} from "./types.js";

const ALLOWED_TASK_OPTIONS = new Set(["project", "mode", "request", "base_sha", "head_sha"]);
const DISCUSS_ROUND_TIMEOUT_MS = 30 * 60 * 1000;
const UNCERTAIN_DISPATCH_ERROR_RE =
  /timeout|timed\s*out|etimedout|econnreset|epipe|socket\s+hang\s+up|502|504|ambiguous|uncertain|network|aborted|unknown/i;

function isUncertainDispatchError(errorText: string | null | undefined): boolean {
  return Boolean(errorText && UNCERTAIN_DISPATCH_ERROR_RE.test(errorText));
}

interface NormalizedTreeControlState {
  paused: boolean;
  activeHoldId: string | null;
  holdRootIssueId: string | null;
  isRootHold: boolean | null;
  activePauseHold: ActivePauseHold | null;
  executionBlocker: TreeControlState["executionBlocker"];
  runnerHealth: TreeControlState["runnerHealth"];
}

function normalizeTreeControlState(
  state: TreeControlState,
  issueId: string
): NormalizedTreeControlState {
  const activePauseHold = state.activePauseHold ?? null;
  const activeHoldId = activePauseHold?.holdId ?? state.activeHoldId ?? null;
  const paused = activePauseHold !== null ? true : Boolean(state.paused);
  const holdRootIssueId =
    activePauseHold?.rootIssueId ??
    state.holdRootIssueId ??
    (paused ? issueId : null);
  const isRootHold =
    activePauseHold !== null
      ? activePauseHold.isRoot
      : state.isRootHold !== undefined && state.isRootHold !== null
        ? state.isRootHold
        : paused
          ? holdRootIssueId === issueId
          : null;

  return {
    paused,
    activeHoldId,
    holdRootIssueId,
    isRootHold,
    activePauseHold,
    executionBlocker: state.executionBlocker ?? null,
    runnerHealth: state.runnerHealth
  };
}

function parseApprovalComponentCustomId(customId: string): {
  nonce: string;
  actionSuffix: ApprovalAction | null;
} | null {
  if (!customId.startsWith("pdt:approval:")) {
    return null;
  }
  const raw = customId.slice("pdt:approval:".length).trim();
  if (!raw) return null;

  const colonIdx = raw.indexOf(":");
  if (colonIdx < 0) {
    return { nonce: raw, actionSuffix: null };
  }

  const nonce = raw.slice(0, colonIdx).trim();
  const suffix = raw.slice(colonIdx + 1).trim().toLowerCase();
  if (!nonce) return null;

  if (suffix === "approve") {
    return { nonce, actionSuffix: "approve" };
  }
  if (suffix === "reject" || suffix === "request_changes") {
    return { nonce, actionSuffix: "request_changes" };
  }
  return null;
}

/**
 * Handles slash commands (/task, /status, /note, /pause, /resume), A07/P1-03 human
 * approval lifecycle (automatic sync-driven card emission + atomic single-use button
 * verification), A06 2-round discuss convergence, and A11 bot disconnect/reconnect alerts.
 */
export class ApprovalWorkflow implements ApprovalWorkflowContract {
  private readonly inFlightInteractions = new Map<string, Promise<InteractionHandleResult>>();
  private readonly inFlightDiscussDispatchIds = new Set<number>();

  constructor(private readonly ctx: CoordinatorContext) {}

  private makeCorrelationId(): string {
    return `err-${randomUUID().slice(0, 8)}`;
  }

  /**
   * R2-04 / R3-10: Sends Discord native Deferred ACK (type 5) BEFORE any Paperclip I/O so
   * interactions always meet Discord's strict 3-second initial response deadline, then delivers
   * the final response via `editOriginalInteractionResponse` (or fallback `respondToInteraction`).
   * Unexpected backend errors are logged ONLY in sanitized audit logs with a correlation ID and
   * NEVER interpolated into public Discord replies.
   */
  private async respondWithDeferredAck(
    interaction: DiscordInteraction,
    ephemeral: boolean,
    work: () => Promise<DiscordInteractionResponse>
  ): Promise<{
    payload: DiscordInteractionResponse;
    backendError: boolean;
    safeError?: string;
    correlationId?: string;
  }> {
    await this.ctx.discord.respondToInteraction(
      "paperclip",
      interaction.interactionId,
      interaction.interactionToken,
      {
        content: "",
        deferred: true,
        ephemeral
      }
    );

    let finalPayload: DiscordInteractionResponse;
    let backendError = false;
    let capturedSafeError: string | undefined;
    let capturedCorrelationId: string | undefined;

    try {
      const workResponse = await work();
      finalPayload = {
        ...workResponse,
        content: workResponse.content ?? "",
        ephemeral: workResponse.ephemeral ?? ephemeral
      };
    } catch (err) {
      backendError = true;
      const correlationId = this.makeCorrelationId();
      capturedCorrelationId = correlationId;
      const safeErr = formatSafeInternalError(
        err,
        interaction.interactionToken ? [interaction.interactionToken] : []
      );
      capturedSafeError = safeErr;
      this.ctx.store.appendAuditLog({
        action: "interaction_backend_error",
        actorType: "human",
        actorId: interaction.userId,
        threadId: interaction.channelId,
        outcome: "backend_error",
        detail: {
          correlationId,
          interactionId: interaction.interactionId,
          kind: interaction.kind,
          commandName: interaction.kind === "command" ? interaction.commandName : undefined,
          error: safeErr
        },
        nowIso: this.ctx.nowIso()
      });
      finalPayload = {
        content: formatPublicBackendError(correlationId),
        ephemeral
      };
    }

    try {
      if (typeof this.ctx.discord.editOriginalInteractionResponse === "function") {
        await this.ctx.discord.editOriginalInteractionResponse(
          interaction.interactionToken,
          finalPayload
        );
      } else {
        await this.ctx.discord.respondToInteraction(
          "paperclip",
          interaction.interactionId,
          interaction.interactionToken,
          finalPayload
        );
      }
    } catch (editErr) {
      const safeEditErr = formatSafeInternalError(
        editErr,
        interaction.interactionToken ? [interaction.interactionToken] : []
      );
      this.ctx.store.appendAuditLog({
        action: "interaction_edit_failed",
        actorType: "human",
        actorId: interaction.userId,
        threadId: interaction.channelId,
        outcome: "edit_original_failed",
        detail: {
          interactionId: interaction.interactionId,
          kind: interaction.kind,
          commandName: interaction.kind === "command" ? interaction.commandName : undefined,
          error: safeEditErr
        },
        nowIso: this.ctx.nowIso()
      });
    }

    return {
      payload: finalPayload,
      backendError,
      safeError: capturedSafeError,
      correlationId: capturedCorrelationId
    };
  }

  private verifyFrozenSlashTaskIdentity(payload: SlashTaskRecoveryPayload):
    | { status: "ok"; frozen: FrozenSlashTaskIdentity; project: ProjectConfig }
    | { status: "missing_frozen_identity"; reason: "missing_frozen_task_identity" }
    | { status: "authorization_revoked"; reason: "authorization_revoked" }
    | { status: "config_drift"; reason: string; detail: Record<string, unknown> } {
    const frozen = payload.frozenIdentity;
    if (
      !frozen ||
      !frozen.companyId?.trim() ||
      !frozen.projectId?.trim() ||
      !frozen.projectAlias?.trim() ||
      !frozen.repoAlias?.trim() ||
      !frozen.guildId?.trim() ||
      !frozen.parentChannelId?.trim() ||
      !frozen.initiatorUserId?.trim() ||
      (payload.mode === "develop" && !frozen.developerAgentId?.trim()) ||
      (payload.mode !== "discuss" && !frozen.reviewerAgentId?.trim())
    ) {
      return { status: "missing_frozen_identity", reason: "missing_frozen_task_identity" };
    }
    const drift = (reason: string, detail: Record<string, unknown>) =>
      ({ status: "config_drift", reason, detail }) as const;

    if (
      payload.projectAlias !== frozen.projectAlias ||
      payload.guildId !== frozen.guildId ||
      payload.channelId !== frozen.parentChannelId ||
      payload.userId !== frozen.initiatorUserId
    ) {
      return drift("payload_frozen_mismatch", {
        frozenProjectAlias: frozen.projectAlias,
        payloadProjectAlias: payload.projectAlias
      });
    }
    if (this.ctx.config.discord.guildId !== frozen.guildId) {
      return drift("guild_id_changed", {
        frozenGuildId: frozen.guildId,
        currentGuildId: this.ctx.config.discord.guildId
      });
    }
    if (this.ctx.config.discord.parentChannelId !== frozen.parentChannelId) {
      return drift("parent_channel_id_changed", {
        frozenParentChannelId: frozen.parentChannelId,
        currentParentChannelId: this.ctx.config.discord.parentChannelId
      });
    }

    const currentProject = isSafeAlias(frozen.projectAlias)
      ? this.ctx.config.projects[frozen.projectAlias]
      : undefined;
    if (!currentProject) {
      return drift("project_alias_removed", { frozenProjectAlias: frozen.projectAlias });
    }
    if (currentProject.companyId !== frozen.companyId) {
      return drift("project_company_id_changed", {
        frozenCompanyId: frozen.companyId,
        currentCompanyId: currentProject.companyId
      });
    }
    if (currentProject.projectId !== frozen.projectId) {
      return drift("project_id_remapped", {
        frozenProjectId: frozen.projectId,
        currentProjectId: currentProject.projectId
      });
    }
    if ((currentProject.repoAlias?.trim() ?? "") !== frozen.repoAlias.trim()) {
      return drift("repo_alias_changed", {
        frozenRepoAlias: frozen.repoAlias,
        currentRepoAlias: currentProject.repoAlias
      });
    }
    if (
      (frozen.developerAgentId &&
        !currentProject.allowedAgentIds.includes(frozen.developerAgentId)) ||
      (frozen.reviewerAgentId && !currentProject.allowedAgentIds.includes(frozen.reviewerAgentId))
    ) {
      return drift("designated_agent_revoked", {
        frozenDeveloperAgentId: frozen.developerAgentId ?? null,
        frozenReviewerAgentId: frozen.reviewerAgentId ?? null
      });
    }

    const currentPaperclipUserId =
      this.ctx.config.discord.humanUserMap?.[frozen.initiatorUserId]?.paperclipUserId ?? null;
    if (
      currentPaperclipUserId !== (frozen.initiatorPaperclipUserId ?? null)
    ) {
      return drift("initiator_paperclip_user_changed", {
        initiatorUserId: frozen.initiatorUserId,
        frozenInitiatorPaperclipUserId: frozen.initiatorPaperclipUserId ?? null,
        currentInitiatorPaperclipUserId: currentPaperclipUserId
      });
    }
    if (!this.ctx.config.discord.allowedHumanDiscordUserIds.includes(frozen.initiatorUserId)) {
      return { status: "authorization_revoked", reason: "authorization_revoked" };
    }
    return { status: "ok", frozen, project: currentProject };
  }

  private finalizeRejectedSlashTaskRecovery(params: {
    eventKey: string;
    leaseOwner: string;
    issueId: string | null;
    threadId: string | null;
    authorId: string;
    status: "missing_frozen_identity" | "config_drift" | "authorization_revoked";
    reason: string;
    detail?: Record<string, unknown>;
  }): void {
    const nowIso = this.ctx.nowIso();
    if (params.status === "authorization_revoked") {
      this.ctx.store.appendAuditLog({
        action: "slash_task_recovery_rejected",
        actorType: "system",
        actorId: "coordinator",
        issueId: params.issueId,
        threadId: params.threadId,
        outcome: "authorization_revoked",
        detail: { eventKey: params.eventKey, authorId: params.authorId, ...(params.detail ?? {}) },
        nowIso
      });
      this.ctx.store.releaseInboundEventLease(params.eventKey, params.leaseOwner, "ignored", nowIso);
      return;
    }
    const lastError =
      params.status === "missing_frozen_identity"
        ? params.reason
        : `frozen_identity_drift:${params.reason}`;
    this.ctx.store.appendAuditLog({
      action:
        params.status === "missing_frozen_identity"
          ? "task_recovery_manual_intervention_required"
          : "task_recovery_config_drift_blocked",
      actorType: "system",
      actorId: "coordinator",
      issueId: params.issueId,
      threadId: params.threadId,
      outcome: params.reason,
      detail: {
        eventKey: params.eventKey,
        authorId: params.authorId,
        lastError,
        ...(params.detail ?? {})
      },
      nowIso
    });
    this.ctx.store.releaseInboundEventLease(
      params.eventKey,
      params.leaseOwner,
      "needs_manual_recovery",
      nowIso,
      lastError
    );
  }

  private auditCommandScopeViolation(
    interaction: DiscordInteraction,
    binding: ThreadBinding,
    phase: string,
    reason: string,
    extraDetail: Record<string, unknown> = {}
  ): void {
    this.ctx.store.appendAuditLog({
      action: "inbound_scope_violation",
      actorType: "human",
      actorId: interaction.userId,
      issueId: binding.rootIssueId,
      threadId: binding.threadId,
      outcome: reason,
      detail: {
        phase,
        interactionId: interaction.interactionId,
        expectedCompanyId: binding.companyId,
        expectedProjectId: binding.projectId,
        ...extraDetail
      },
      nowIso: this.ctx.nowIso()
    });
  }

  private auditScopeCheckUnavailable(
    interaction: DiscordInteraction,
    binding: ThreadBinding,
    phase: string,
    error: string,
    extraDetail: Record<string, unknown> = {}
  ): void {
    this.ctx.store.appendAuditLog({
      action: "inbound_scope_check_unavailable",
      actorType: "human",
      actorId: interaction.userId,
      issueId: binding.rootIssueId,
      threadId: binding.threadId,
      outcome: "scope_check_unavailable",
      detail: {
        phase,
        interactionId: interaction.interactionId,
        error: formatSafeInternalError(error),
        ...extraDetail
      },
      nowIso: this.ctx.nowIso()
    });
  }

  private async runBoundThreadCommand(
    interaction: DiscordSlashCommandInteraction,
    options: {
      ephemeral: boolean;
      phase: "slash_note" | "slash_status" | "slash_pause" | "slash_resume";
      precheck?: (binding: ThreadBinding) => { reason: string; content: string } | null;
    },
    work: (ctx: {
      binding: ThreadBinding;
      issue: PaperclipIssue;
      project: ProjectConfig;
      repoAlias: string;
    }) => Promise<{ result: InteractionHandleResult; response: DiscordInteractionResponse }>
  ): Promise<InteractionHandleResult> {
    const binding = this.ctx.store.getThreadBindingByThreadId(interaction.channelId);
    const earlyFail = !binding
      ? {
          reason: "not_in_bound_thread",
          content: `[系统摘要] \`/${interaction.commandName}\` 只能在已绑定任务的讨论串中使用。`
        }
      : options.precheck?.(binding) ?? null;
    if (!binding || earlyFail) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        { content: earlyFail!.content, ephemeral: true }
      );
      return { ok: false, reason: earlyFail!.reason };
    }

    let handleResult: InteractionHandleResult = {
      ok: false,
      reason: "backend_error",
      issueId: binding.rootIssueId,
      threadId: binding.threadId
    };

    await this.respondWithDeferredAck(interaction, options.ephemeral, async () => {
      const scope = await this.ctx.verifyLiveIssueScope(binding, { allowTerminal: true });
      if (scope.status === "out_of_scope") {
        this.auditCommandScopeViolation(interaction, binding, options.phase, scope.reason, {
          actualCompanyId: scope.issue?.companyId ?? null,
          actualProjectId: scope.issue?.projectId ?? null
        });
        handleResult = {
          ok: false,
          reason: scope.reason,
          issueId: binding.rootIssueId,
          threadId: binding.threadId
        };
        return {
          content: `[系统摘要] 拒绝执行 \`/${interaction.commandName}\`：目标任务已不在当前受控项目作用域内（\`${scope.reason}\`）。`,
          ephemeral: options.ephemeral
        };
      }
      if (scope.status === "unavailable") {
        this.auditScopeCheckUnavailable(interaction, binding, options.phase, scope.error);
        throw new Error(`scope_check_unavailable: ${scope.error}`);
      }
      const outcome = await work({
        binding,
        issue: scope.issue,
        project: scope.project,
        repoAlias: scope.repoAlias
      });
      handleResult = outcome.result;
      return outcome.response;
    });
    return handleResult;
  }

  private async verifyAncestorHoldScope(
    interaction: DiscordSlashCommandInteraction,
    binding: ThreadBinding,
    targetRootId: string,
    phase: "slash_status_ancestor_hold" | "slash_pause_ancestor_hold" | "slash_resume_ancestor_hold"
  ): Promise<
    | { status: "authorized" }
    | { status: "out_of_scope"; reason: string }
    | { status: "unavailable"; error: string }
  > {
    const scope = await this.ctx.verifyLiveIssueScope(binding, {
      targetIssueId: targetRootId,
      allowTerminal: true
    });
    if (scope.status === "authorized") return { status: "authorized" };
    if (scope.status === "out_of_scope") {
      this.auditCommandScopeViolation(interaction, binding, phase, scope.reason, {
        targetIssueId: targetRootId,
        actualCompanyId: scope.issue?.companyId ?? null,
        actualProjectId: scope.issue?.projectId ?? null
      });
      return { status: "out_of_scope", reason: scope.reason };
    }
    this.auditScopeCheckUnavailable(interaction, binding, phase, scope.error, {
      targetIssueId: targetRootId
    });
    return { status: "unavailable", error: scope.error };
  }

  private notifyApprovalCardBlocked(params: {
    binding: ThreadBinding;
    issueId: string;
    eventKey: string;
    content: string;
    auditAction: string;
    auditOutcome: string;
    auditDetail: Record<string, unknown>;
    nowIso: string;
  }): { deduplicated: boolean } {
    const alreadyEnqueued = this.ctx.store
      .listOutboxForThread(params.binding.threadId)
      .some((o) => o.commentId === params.eventKey);
    this.ctx.enqueueSystemSummaryNotice({
      threadId: params.binding.threadId,
      issueId: params.issueId,
      sourceIssueId: params.issueId,
      eventKey: params.eventKey,
      content: params.content,
      nowIso: params.nowIso
    });
    if (!alreadyEnqueued) {
      this.ctx.store.appendAuditLog({
        action: params.auditAction,
        actorType: "system",
        actorId: "coordinator",
        issueId: params.issueId,
        threadId: params.binding.threadId,
        outcome: params.auditOutcome,
        detail: params.auditDetail,
        nowIso: params.nowIso
      });
    }
    return { deduplicated: alreadyEnqueued };
  }

  private applySupersededHandoffUpdate(params: {
    binding: ThreadBinding;
    issue: PaperclipIssue;
    stageAttemptId: string;
    latestCandidateBaseSha?: string | null;
    latestCandidateHeadSha?: string | null;
    latestHandoffCommentId?: string | null;
    latestHandoffCreatedAt?: string | null;
    invalidateStageAttemptId?: string | null;
    detectedAtClick: boolean;
    nowIso: string;
  }): number {
    const { binding, issue, nowIso } = params;
    if (!params.latestCandidateHeadSha || !params.latestHandoffCommentId) {
      this.ctx.store.recordReviewedHandoff(binding.threadId, { reviewedHeadSha: null }, nowIso);
      return this.ctx.store.invalidateChallengesForIssue(issue.id, "candidate_sha_changed", nowIso);
    }
    const { developerAgentId } = this.ctx.resolveDesignatedDevAndReviewer(issue, binding);
    const handoffUpdate = this.ctx.store.recordVerifiedDeveloperHandoff(
      binding.threadId,
      {
        ...(params.latestCandidateBaseSha !== undefined
          ? { baseSha: params.latestCandidateBaseSha }
          : {}),
        headSha: params.latestCandidateHeadSha,
        handoffCommentId: params.latestHandoffCommentId,
        ...(params.latestHandoffCreatedAt !== undefined
          ? { handoffCreatedAt: params.latestHandoffCreatedAt }
          : {}),
        developerAgentId
      },
      nowIso
    );
    let invalidated = handoffUpdate.invalidatedChallenges;
    if (!handoffUpdate.shaChanged) {
      this.ctx.store.recordReviewedHandoff(binding.threadId, { reviewedHeadSha: null }, nowIso);
      invalidated += this.ctx.store.invalidateChallengesForIssue(
        issue.id,
        "candidate_sha_changed",
        nowIso
      );
    }
    this.ctx.store.appendAuditLog({
      action: "verified_developer_handoff_recorded",
      actorType: "system",
      actorId: developerAgentId ?? "coordinator",
      issueId: issue.id,
      threadId: binding.threadId,
      outcome: "sha_updated_requires_review",
      detail: {
        commentId: params.latestHandoffCommentId,
        handoffCommentId: params.latestHandoffCommentId,
        previousHeadSha: handoffUpdate.previousHeadSha,
        newHeadSha: params.latestCandidateHeadSha,
        invalidatedChallenges: invalidated,
        invalidatedReviewedStageAttemptId: params.invalidateStageAttemptId ?? params.stageAttemptId,
        ...(params.detectedAtClick ? { detectedAtClick: true } : {})
      },
      nowIso
    });
    return invalidated;
  }

  private getPaperclipUiBaseUrl(): string {
    return (this.ctx.config.paperclip.publicBaseUrl ?? this.ctx.config.paperclip.baseUrl).replace(
      /\/+$/,
      ""
    );
  }

  private buildIssueUrl(issueId: string): string {
    return `${this.getPaperclipUiBaseUrl()}/issues/${encodeURIComponent(issueId)}`;
  }

  private resolveAuthorizedHumanApprover(
    targetPaperclipUserId: string | null
  ): { discordUserId: string; paperclipUserId: string } | null {
    if (!targetPaperclipUserId) return null;
    const humanUserMap = this.ctx.config.discord.humanUserMap;
    if (!humanUserMap) return null;

    for (const [discordUserId, mapping] of Object.entries(humanUserMap)) {
      if (!this.ctx.config.discord.allowedHumanDiscordUserIds.includes(discordUserId)) {
        continue;
      }
      if (mapping?.paperclipUserId === targetPaperclipUserId) {
        return { discordUserId, paperclipUserId: mapping.paperclipUserId };
      }
    }
    return null;
  }

  private formatDispatchReceiptLine(res: ParticipantDispatchResult): string {
    const bot = findBotByAgentId(this.ctx.config, res.agentId);
    const displayName = bot?.displayName ?? res.agentId;
    const childTag = res.delegatedChildIssueId
      ? `，独立子任务 \`${res.delegatedChildIdentifier ?? res.delegatedChildIssueId}\``
      : "";

    if (res.receipt.skipped) {
      return `${displayName}：唤醒已请求但被跳过（reason=\`${res.receipt.skipReason ?? "wakeup_skipped"}\`，未确认运行${childTag}）`;
    }
    if (res.receipt.runningConfirmed) {
      return `${displayName}：已受理并确认运行中（run=\`${res.receipt.runId ?? "unknown"}\`${childTag}）`;
    }
    if (res.receipt.accepted) {
      return `${displayName}：已受理排队（尚未确认实际运行${res.receipt.runId ? `，run=\`${res.receipt.runId}\`` : ""}${childTag}）`;
    }
    return `${displayName}：已发送请求（尚未收到运行受理回执，未确认运行${childTag}）`;
  }

  // ---------- Slash Commands & Component Interactions (A04, A06, A07, A10, P1-05) ----------

  async handleInteraction(interaction: DiscordInteraction): Promise<InteractionHandleResult> {
    const nowIso = this.ctx.nowIso();

    // A10: ONLY Paperclip Bot may process slash commands or approval interactions
    if (interaction.receivedByBot !== "paperclip") {
      this.ctx.store.appendAuditLog({
        action: "interaction_rejected",
        actorType: "bot",
        actorId: interaction.receivedByBot,
        outcome: "rejected_non_paperclip_bot",
        detail: { interactionId: interaction.interactionId, kind: interaction.kind },
        nowIso
      });
      return { ok: false, reason: "only_paperclip_bot_handles_interactions" };
    }

    // A04: Guild & human allowlist enforcement
    if (
      interaction.guildId !== this.ctx.config.discord.guildId ||
      !this.ctx.config.discord.allowedHumanDiscordUserIds.includes(interaction.userId)
    ) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        {
          content: "[系统摘要] 无权操作：仅受控频道的授权人类成员可执行该指令。",
          ephemeral: true
        }
      );
      this.ctx.store.appendAuditLog({
        action: "interaction_rejected",
        actorType: "human",
        actorId: interaction.userId,
        outcome: "rejected_unauthorized",
        detail: {
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          kind: interaction.kind
        },
        nowIso
      });
      return { ok: false, reason: "unauthorized_user_or_guild" };
    }

    // Single-flight in-process dedupe for concurrent duplicate interaction deliveries
    const flightKey = `${interaction.guildId}:${interaction.channelId}:ix:${interaction.interactionId}`;
    const existingFlight = this.inFlightInteractions.get(flightKey);
    if (existingFlight) {
      await existingFlight.catch(() => undefined);
      return { ok: true, reason: "duplicate_interaction_ignored" };
    }

    const work = this.executeInteraction(interaction);
    this.inFlightInteractions.set(flightKey, work);
    try {
      return await work;
    } finally {
      this.inFlightInteractions.delete(flightKey);
    }
  }

  private async executeInteraction(
    interaction: DiscordInteraction
  ): Promise<InteractionHandleResult> {
    // R3-11: `/task` uses durable staged `inbound_events` lease (`targetKind: "slash_task"`)
    // so mid-creation/readback failures remain `"failed"` and recoverable on startup.
    if (interaction.kind === "command" && interaction.commandName === "task") {
      return this.handleTaskCommand(interaction);
    }

    const nowIso = this.ctx.nowIso();

    // Durable deduplication by interactionId
    const claim = this.ctx.store.claimInboundEvent({
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      messageId: `ix:${interaction.interactionId}`,
      authorDiscordUserId: interaction.userId,
      content: interaction.kind === "command" ? `/${interaction.commandName}` : interaction.customId,
      contentComplete: true,
      targetKind: interaction.kind,
      nowIso
    });
    if (claim.isReplay && claim.event?.status === "completed") {
      return { ok: true, reason: "duplicate_interaction_ignored" };
    }

    try {
      if (interaction.kind === "component") {
        const res = await this.handleComponentInteraction(interaction, claim.eventKey);
        this.ctx.store.updateInboundEvent(
          claim.eventKey,
          {
            status: "completed",
            rootIssueId: res.issueId ?? null,
            threadId: res.threadId ?? null
          },
          this.ctx.nowIso()
        );
        return res;
      }

      let res: InteractionHandleResult;
      switch (interaction.commandName) {
        case "note":
          res = await this.handleNoteCommand(interaction);
          break;
        case "status":
          res = await this.handleStatusCommand(interaction);
          break;
        case "pause":
          res = await this.handlePauseCommand(interaction);
          break;
        case "resume":
          res = await this.handleResumeCommand(interaction);
          break;
        default:
          res = { ok: false, reason: "unknown_command" };
      }

      this.ctx.store.updateInboundEvent(
        claim.eventKey,
        {
          status: "completed",
          rootIssueId: res.issueId ?? null,
          threadId: res.threadId ?? null
        },
        this.ctx.nowIso()
      );
      return res;
    } catch (err) {
      this.ctx.store.updateInboundEvent(claim.eventKey, { status: "failed" }, this.ctx.nowIso());
      throw err;
    }
  }

  private async handleTaskCommand(
    interaction: DiscordSlashCommandInteraction
  ): Promise<InteractionHandleResult> {
    const nowIso = this.ctx.nowIso();

    if (interaction.channelId !== this.ctx.config.discord.parentChannelId) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        {
          content: "[系统摘要] 请在受控父频道内使用 `/task` 创建新任务。",
          ephemeral: true
        }
      );
      return { ok: false, reason: "wrong_channel_for_task" };
    }

    const forbiddenOptKeys = Object.keys(interaction.options).filter(
      (k) => !ALLOWED_TASK_OPTIONS.has(k) && interaction.options[k] !== undefined
    );
    if (forbiddenOptKeys.length > 0) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        {
          content: `[系统摘要] 拒绝非法参数（${forbiddenOptKeys.join(", ")}）：禁止通过用户输入覆盖路径、URL、系统命令、组织或身份。`,
          ephemeral: true
        }
      );
      this.ctx.store.appendAuditLog({
        action: "task_command_rejected",
        actorType: "human",
        actorId: interaction.userId,
        outcome: "forbidden_override_options",
        detail: { forbiddenOptKeys },
        nowIso
      });
      return { ok: false, reason: "forbidden_override_options" };
    }

    const projectAlias = String(interaction.options.project ?? "").trim();
    const mode = String(interaction.options.mode ?? "").trim() as TaskMode;
    const requestText = String(interaction.options.request ?? "").trim();
    const baseSha = interaction.options.base_sha
      ? String(interaction.options.base_sha).trim()
      : null;
    const headSha = interaction.options.head_sha
      ? String(interaction.options.head_sha).trim()
      : null;

    // DESIGN.md §1: Reject paths, URLs, shell commands, unknown project aliases
    if (
      !isSafeAlias(projectAlias) ||
      FORBIDDEN_INPUT_PATTERNS.some((re) => re.test(projectAlias)) ||
      !this.ctx.config.projects[projectAlias]
    ) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        {
          content:
            "[系统摘要] 无效的项目别名：只能选择配置白名单中的项目别名，禁止传入路径、URL、系统命令或身份覆盖。",
          ephemeral: true
        }
      );
      this.ctx.store.appendAuditLog({
        action: "task_command_rejected",
        actorType: "human",
        actorId: interaction.userId,
        outcome: "invalid_project_alias",
        detail: { projectAlias },
        nowIso
      });
      return { ok: false, reason: "invalid_project_alias" };
    }

    if (mode !== "discuss" && mode !== "develop" && mode !== "review") {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        { content: "[系统摘要] 模式必须为 `discuss`、`develop` 或 `review`。", ephemeral: true }
      );
      return { ok: false, reason: "invalid_mode" };
    }

    if (!requestText) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        { content: "[系统摘要] 需求描述不能为空。", ephemeral: true }
      );
      return { ok: false, reason: "empty_request" };
    }

    if ((baseSha && !GIT_SHA_RE.test(baseSha)) || (headSha && !GIT_SHA_RE.test(headSha))) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        {
          content: "[系统摘要] `base_sha` / `head_sha` 必须为 7-40 位十六进制 Git SHA。",
          ephemeral: true
        }
      );
      return { ok: false, reason: "invalid_sha" };
    }

    const project = this.ctx.config.projects[projectAlias]!;
    const safeRequest = redactText(requestText).text;
    const initiatorPaperclipUserId =
      this.ctx.config.discord.humanUserMap?.[interaction.userId]?.paperclipUserId ?? null;
    const developerAgentId = mode === "develop" ? project.defaultDeveloperAgentId : null;
    const reviewerAgentId =
      mode === "develop" || mode === "review" ? project.defaultReviewerAgentId : null;

    const frozenIdentity: FrozenSlashTaskIdentity = {
      companyId: project.companyId,
      projectId: project.projectId,
      projectAlias,
      repoAlias: project.repoAlias,
      guildId: interaction.guildId,
      parentChannelId: interaction.channelId,
      initiatorUserId: interaction.userId,
      initiatorPaperclipUserId,
      developerAgentId,
      reviewerAgentId
    };

    const payload: SlashTaskRecoveryPayload = {
      projectAlias,
      mode,
      request: safeRequest,
      userId: interaction.userId,
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      interactionId: interaction.interactionId,
      baseSha,
      headSha,
      developerAgentId,
      reviewerAgentId,
      // Freeze the candidate pool before the first network operation. Recovery may
      // remove ineligible participants, but cannot introduce newly configured ones.
      discussParticipants: mode === "discuss" ? [...project.allowedAgentIds] : [],
      createdIssueId: null,
      createdThreadId: null,
      frozenIdentity
    };

    const leaseOwner = `slash-task:${interaction.interactionId}:${randomBytes(4).toString("hex")}`;
    const lease = this.ctx.store.acquireInboundEventLease({
      guildId: interaction.guildId,
      channelId: interaction.channelId,
      messageId: `ix:${interaction.interactionId}`,
      authorId: interaction.userId,
      content: "/task",
      hasFullContent: true,
      receivedByBot: "paperclip",
      leaseOwner,
      targetKind: "slash_task",
      insertOnly: true,
      interactionPayloadJson: JSON.stringify(payload),
      nowIso
    });

    if (lease.outcome === "already_completed" || lease.outcome === "locked_by_other") {
      return { ok: true, reason: "duplicate_interaction_ignored" };
    }
    if (lease.outcome !== "acquired") {
      return { ok: false, reason: lease.outcome };
    }

    let handleResult: InteractionHandleResult = {
      ok: false,
      reason: "backend_error"
    };

    // R2-04 / R3-11: Send Discord native Deferred ACK (< 3s) BEFORE any Muse / Discord-thread / Paperclip I/O
    let ackResult: {
      payload: DiscordInteractionResponse;
      backendError: boolean;
      safeError?: string;
      correlationId?: string;
    };
    try {
      ackResult = await this.respondWithDeferredAck(interaction, true, async () => {
        const staged = await this.executeStagedSlashTask({
          eventKey: lease.eventKey,
          leaseOwner,
          payload,
          existingCreatedThreadId: lease.event.createdThreadId,
          existingCreatedIssueId: lease.event.createdIssueId,
          isRecovery: false
        });
        handleResult = staged.result;
        return { content: staged.replyContent, ephemeral: true };
      });
    } catch (err) {
      this.ctx.store.releaseInboundEventLease(
        lease.eventKey,
        leaseOwner,
        "failed",
        this.ctx.nowIso(),
        formatSafeInternalError(err, interaction.interactionToken ? [interaction.interactionToken] : [])
      );
      throw err;
    }

    // R3-11: If any Paperclip/Discord backend error occurred inside deferred work (e.g. getIssue readback
    // failure after thread + backlog creation), keep inbound_events as `"failed"` with persisted artifacts
    // so `recoverPendingTaskCreations()` completes binding + verification + promotion without duplicates!
    if (ackResult.backendError) {
      this.ctx.store.releaseInboundEventLease(
        lease.eventKey,
        leaseOwner,
        "failed",
        this.ctx.nowIso(),
        ackResult.safeError ?? "backend_error"
      );
      const latestLease = this.ctx.store.getInboundEventLease(lease.eventKey);
      return {
        ok: false,
        reason: "backend_error",
        ...(latestLease?.createdIssueId ? { issueId: latestLease.createdIssueId } : {}),
        ...(latestLease?.createdThreadId ? { threadId: latestLease.createdThreadId } : {})
      };
    }

    return handleResult;
  }

  private async executeStagedSlashTask(params: {
    eventKey: string;
    leaseOwner: string;
    payload: SlashTaskRecoveryPayload;
    existingCreatedThreadId: string | null;
    existingCreatedIssueId: string | null;
    isRecovery: boolean;
  }): Promise<{ result: InteractionHandleResult; replyContent: string }> {
    const { eventKey, leaseOwner, payload, isRecovery } = params;
    const identityCheck = this.verifyFrozenSlashTaskIdentity(payload);
    if (identityCheck.status !== "ok") {
      this.finalizeRejectedSlashTaskRecovery({
        eventKey,
        leaseOwner,
        issueId: params.existingCreatedIssueId ?? payload.createdIssueId ?? null,
        threadId: params.existingCreatedThreadId ?? payload.createdThreadId ?? null,
        authorId: payload.userId,
        status: identityCheck.status,
        reason: identityCheck.reason,
        detail: {
          isRecovery,
          ...(identityCheck.status === "config_drift" ? identityCheck.detail : {})
        }
      });
      return {
        result: { ok: false, reason: identityCheck.reason },
        replyContent:
          identityCheck.status === "authorization_revoked"
            ? "[系统摘要] 发起人权限已变更或撤销，已停止恢复。"
            : "[系统摘要] 待恢复任务与原始冻结身份或当前受控配置不一致，已转入人工处理。"
      };
    }

    const { frozen, project } = identityCheck;
    const humanPaperclipUserId = frozen.initiatorPaperclipUserId ?? undefined;
    const safeRequest = redactText(payload.request).text;
    const mode = payload.mode;
    const projectAlias = frozen.projectAlias;
    const repoAlias = frozen.repoAlias;
    const developerAgentId =
      mode === "develop" ? (frozen.developerAgentId ?? project.defaultDeveloperAgentId) : null;
    const reviewerAgentId =
      mode === "develop" || mode === "review"
        ? (frozen.reviewerAgentId ?? project.defaultReviewerAgentId)
        : null;
    const baseSha = payload.baseSha ?? null;
    const headSha = payload.headSha ?? null;

    // External research is opt-in via an explicit, standalone @Muse only.
    const museId = this.ctx.config.bots.muse?.paperclipAgentId;
    const dedicatedResearchProject = this.ctx.config.muse.enabled && museId &&
      project.allowedAgentIds.includes(museId) && Object.keys(this.ctx.config.projects).length > 1;
    if (dedicatedResearchProject || (museId && (developerAgentId === museId || reviewerAgentId === museId))) {
      this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "ignored", this.ctx.nowIso());
      return {
        result: { ok: false, reason: "muse_research_only" },
        replyContent: "[系统摘要] Muse 仅接受单独 @Muse 的脱敏研究简报。"
      };
    }
    const discussParticipants: string[] = [];
    const discussWarnings: string[] = [];
    if (mode === "discuss") {
      const maxParticipants = project.maxDiscussParticipants ?? 3;
      const candidatePool =
        payload.discussParticipants && payload.discussParticipants.length > 0
          ? payload.discussParticipants.filter((id) => project.allowedAgentIds.includes(id))
          : project.allowedAgentIds;
      for (const agentId of candidatePool) {
        if (discussParticipants.length >= maxParticipants) break;
        const bot = findBotByAgentId(this.ctx.config, agentId);
        if (!bot || !isBotEnabled(bot, bot.role)) continue;
        if (bot.role === "muse") {
          discussWarnings.push("已跳过 Muse。外部研究须在主频道单独 @Muse 提交脱敏简报。");
          continue;
        }
        discussParticipants.push(agentId);
      }
      if (discussParticipants.length === 0) {
        const noAgentMsg = `[系统摘要] 无法创建讨论任务：项目 \`${projectAlias}\` 当前没有可用的授权参与者。${discussWarnings.length > 0 ? `\n- ${discussWarnings.join("\n- ")}` : ""}`;
        await this.ctx.discord.postMessage("paperclip", frozen.parentChannelId, {
          content: noAgentMsg
        });
        this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "completed", this.ctx.nowIso());
        return {
          result: { ok: false, reason: "no_available_agents" },
          replyContent: noAgentMsg
        };
      }
      payload.discussParticipants = [...discussParticipants];
    }

    // 1. Create or reuse Discord thread (persisted immediately to inbound_events)
    let threadId = params.existingCreatedThreadId ?? payload.createdThreadId ?? null;
    if (!threadId) {
      const thread = await this.ctx.discord.createThread(
        frozen.parentChannelId,
        `${projectAlias} · ${mode} · ${safeRequest.slice(0, 50)}`
      );
      threadId = thread.id;
      payload.createdThreadId = threadId;
      this.ctx.store.recordInboundArtifacts(
        eventKey,
        {
          createdThreadId: threadId,
          interactionPayloadJson: JSON.stringify(payload)
        },
        this.ctx.nowIso()
      );
    } else {
      payload.createdThreadId = threadId;
    }

    // Build executionPolicy for develop mode (A06: maxReviewRounds=3 + commentRequired=true + review + human approval)
    let executionPolicy: ExecutionPolicy | undefined;
    let initialAssignee: string | undefined;
    if (mode === "develop") {
      initialAssignee = developerAgentId ?? project.defaultDeveloperAgentId;
      executionPolicy = {
        mode: "normal",
        commentRequired: true,
        maxReviewRounds: 3,
        stages: [
          {
            type: "review",
            approvalsNeeded: 1,
            participants: [
              { type: "agent", agentId: reviewerAgentId ?? project.defaultReviewerAgentId }
            ]
          },
          {
            type: "approval",
            approvalsNeeded: 1,
            participants: humanPaperclipUserId
              ? [{ type: "user", userId: humanPaperclipUserId }]
              : []
          }
        ]
      };
    } else if (mode === "review") {
      initialAssignee = reviewerAgentId ?? project.defaultReviewerAgentId;
    } else {
      // Multi-participant discuss leaves root unassigned so wakeups never clobber assigneeAgentId (P1-04)
      initialAssignee = discussParticipants.length === 1 ? discussParticipants[0] : undefined;
    }

    // 2. Create or reuse UNSTARTED backlog issue (persisted immediately to inbound_events)
    let issueId = params.existingCreatedIssueId ?? payload.createdIssueId ?? null;
    if (!issueId) {
      const created = await this.ctx.paperclip.createIssue({
        companyId: frozen.companyId,
        projectId: frozen.projectId,
        title: `[${mode}] ${safeRequest.slice(0, 72)}`,
        description: [
          `模式: ${mode}${mode !== "develop" ? "（只读，禁止写代码）" : ""}`,
          `项目别名: ${projectAlias} (${repoAlias})`,
          ...(baseSha || headSha
            ? [`候选提交: base=${baseSha ?? "未提供"} head=${headSha ?? "未提供"}`]
            : []),
          `发起人 Discord ID: ${frozen.initiatorUserId}`,
          ``,
          `需求:`,
          safeRequest
        ].join("\n"),
        status: "backlog",
        idempotencyKey: `slash-task:${payload.interactionId}`,
        assigneeAgentId: initialAssignee,
        executionPolicy,
        responsibleUserId: humanPaperclipUserId,
        metadata: {
          source: "discord_slash_task",
          mode,
          projectAlias,
          repoAlias,
          baseSha,
          headSha
        }
      });
      issueId = created.issue.id;
      payload.createdIssueId = issueId;
      this.ctx.store.recordInboundArtifacts(
        eventKey,
        {
          createdIssueId: issueId,
          createdThreadId: threadId,
          interactionPayloadJson: JSON.stringify(payload)
        },
        this.ctx.nowIso()
      );
    } else {
      payload.createdIssueId = issueId;
    }

    const wakeAgentIds =
      mode === "discuss"
        ? discussParticipants
        : initialAssignee
          ? [initialAssignee]
          : [];
    const deliveryRows = this.ctx.store.ensureInboundDeliverySteps(
      eventKey,
      ["promote", ...wakeAgentIds.map((id) => `wake:${id}`), "announce"],
      this.ctx.nowIso()
    );
    const deliveryByKey = new Map(deliveryRows.map((d) => [d.recipientKey, d]));

    // 3. Read back & strictly verify scope + executionPolicy BEFORE promoting!
    const readBack = await this.ctx.paperclip.getIssue(issueId);
    if (
      readBack.id !== issueId ||
      readBack.companyId !== frozen.companyId ||
      readBack.projectId !== frozen.projectId
    ) {
      this.finalizeRejectedSlashTaskRecovery({
        eventKey,
        leaseOwner,
        issueId: readBack.id,
        threadId,
        authorId: frozen.initiatorUserId,
        status: "config_drift",
        reason: "live_issue_scope_mismatch",
        detail: {
          expectedCompanyId: frozen.companyId,
          expectedProjectId: frozen.projectId,
          actualCompanyId: readBack.companyId,
          actualProjectId: readBack.projectId ?? null
        }
      });
      return {
        result: {
          ok: false,
          reason: "live_issue_scope_mismatch",
          issueId: readBack.id,
          threadId
        },
        replyContent: "[系统摘要] 待恢复任务所属组织或项目与原始冻结身份不一致，已转入人工处理。"
      };
    }

    const promoteDone = deliveryByKey.get("promote")?.status === "completed";
    const saveBinding = (status: "active" | "unstarted"): void => {
      this.ctx.store.upsertThreadBinding({
        threadId,
        guildId: frozen.guildId,
        parentChannelId: frozen.parentChannelId,
        companyId: frozen.companyId,
        projectAlias,
        projectId: frozen.projectId,
        rootIssueId: readBack.id,
        rootIssueIdentifier: readBack.identifier ?? null,
        mode,
        status,
        developerAgentId,
        reviewerAgentId,
        candidateBaseSha: baseSha,
        candidateHeadSha: headSha,
        discussRound: mode === "discuss" ? 1 : 0,
        discussParticipants,
        discussRespondedInRound: [],
        nowIso: this.ctx.nowIso()
      });
    };

    if (!promoteDone) {
      const verificationErrors = this.verifyCreatedIssueBeforePromote(
        readBack,
        mode,
        frozen
      );
      saveBinding(verificationErrors.length > 0 ? "unstarted" : "active");

      if (verificationErrors.length > 0) {
        const blockedMsg = [
          `[系统摘要] 任务 ${readBack.identifier ?? readBack.id} 策略/映射回读校验未通过，**保持未启动（backlog）**，请人工核对：`,
          ...verificationErrors.map((e) => `- ${e}`)
        ].join("\n");
        await this.ctx.discord.postMessage("paperclip", threadId, {
          content: blockedMsg
        });
        this.ctx.store.appendAuditLog({
          action: "task_promote_blocked",
          actorType: "human",
          actorId: frozen.initiatorUserId,
          issueId: readBack.id,
          threadId,
          outcome: "policy_mismatch_kept_unstarted",
          detail: { verificationErrors, isRecovery },
          nowIso: this.ctx.nowIso()
        });
        this.ctx.store.releaseInboundEventLease(
          eventKey,
          leaseOwner,
          "completed",
          this.ctx.nowIso()
        );
        return {
          result: {
            ok: false,
            reason: "policy_verification_failed_kept_unstarted",
            issueId: readBack.id,
            threadId
          },
          replyContent: blockedMsg
        };
      }

      // 4. Atomic promote via expectedStatusVersion
      await this.ctx.paperclip.promoteIssue(readBack.id, readBack.statusVersion, "todo");
      this.ctx.store.markInboundDeliveryStatus(
        eventKey,
        "promote",
        "completed",
        { resultRef: readBack.id },
        this.ctx.nowIso()
      );
    } else if (!this.ctx.store.getThreadBindingByThreadId(threadId)) {
      saveBinding("active");
    }

    // 5. P1-04 non-clobbering dispatch + 5-state honest wakeup reporting (idempotent per agent)
    const dispatchResults: ParticipantDispatchResult[] = [];
    if (mode === "discuss") {
      const isMulti = discussParticipants.length > 1;
      for (const participantId of discussParticipants) {
        const stepKey = `wake:${participantId}`;
        if (deliveryByKey.get(stepKey)?.status === "completed") {
          continue;
        }
        const res = await this.ctx.dispatchParticipantWakeup({
          rootIssueId: readBack.id,
          agentId: participantId,
          promotedAssignedIssue: !isMulti && readBack.assigneeAgentId === participantId,
          reason: "discord_task_discuss_round_1",
          mode: "discuss",
          isMultiParticipant: isMulti,
          assignTarget: !isMulti,
          idempotencyKey: `task-wake:${payload.interactionId}:${participantId}`,
          companyId: frozen.companyId,
          projectId: frozen.projectId,
          projectAlias,
          responsibleUserId: humanPaperclipUserId,
          threadId,
          delegationTitle: `[discuss · ${findBotByAgentId(this.ctx.config, participantId)?.displayName ?? participantId}] ${safeRequest.slice(0, 56)}`,
          delegationDescription: [
            `模式: discuss（只读讨论子任务，禁止写代码）`,
            `项目别名: ${projectAlias} (${repoAlias})`,
            `父任务: ${readBack.identifier ?? readBack.id}`,
            ``,
            `需求:`,
            safeRequest
          ].join("\n")
        });
        dispatchResults.push(res);
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          stepKey,
          "completed",
          { resultRef: res.receipt.runId ?? res.targetIssueId },
          this.ctx.nowIso()
        );
      }
    } else if (initialAssignee) {
      const stepKey = `wake:${initialAssignee}`;
      if (deliveryByKey.get(stepKey)?.status !== "completed") {
        const res = await this.ctx.dispatchParticipantWakeup({
          rootIssueId: readBack.id,
          agentId: initialAssignee,
          promotedAssignedIssue: readBack.assigneeAgentId === initialAssignee,
          reason: `discord_task_${mode}`,
          mode,
          isMultiParticipant: false,
          assignTarget: true,
          idempotencyKey: `task-wake:${payload.interactionId}:${initialAssignee}`,
          companyId: frozen.companyId,
          projectId: frozen.projectId,
          projectAlias,
          responsibleUserId: humanPaperclipUserId,
          threadId
        });
        dispatchResults.push(res);
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          stepKey,
          "completed",
          { resultRef: res.receipt.runId ?? res.targetIssueId },
          this.ctx.nowIso()
        );
      }
    }

    if (deliveryByKey.get("announce")?.status !== "completed") {
      const devId = developerAgentId ?? project.defaultDeveloperAgentId;
      const revId = reviewerAgentId ?? project.defaultReviewerAgentId;
      const devBot = findBotByAgentId(this.ctx.config, devId);
      const revBot = findBotByAgentId(this.ctx.config, revId);
      const dispatchLines = dispatchResults.map((r) => `  - ${this.formatDispatchReceiptLine(r)}`);

      await this.ctx.discord.postMessage("paperclip", threadId, {
        content: [
          `[系统摘要] **任务台 · ${readBack.identifier ?? readBack.id}** 已启动（模式：\`${mode}\`）`,
          `- 项目：\`${projectAlias}\`（仓库别名：\`${repoAlias}\`）`,
          ...(mode === "develop"
            ? [
                `- 开发者：${devBot?.displayName ?? devId} · 独立审查：${revBot?.displayName ?? revId}`,
                `- 执行策略：已回读核实（\`commentRequired=true\`，\`maxReviewRounds=3\`，连续第 3 次退回转人工）`
              ]
            : []),
          ...(mode === "review"
            ? [
                `- 独立审查者：${revBot?.displayName ?? revId}（只读，不修改候选提交）`,
                `- 候选范围：base=\`${baseSha ?? "未提供"}\` -> head=\`${headSha ?? "未提供"}\``
              ]
            : []),
          ...(mode === "discuss"
            ? [
                `- 讨论参与者：${discussParticipants.map((id) => findBotByAgentId(this.ctx.config, id)?.displayName ?? id).join("、") || "无可用成员"}`,
                `- 规则：最多 ${this.ctx.config.reliability.maxDiscussRounds} 轮交叉讨论，禁止写代码`
              ]
            : []),
          ...(dispatchLines.length > 0 ? [`- 派发回执：`, ...dispatchLines] : []),
          ...(discussWarnings.length > 0
            ? [`- 分派提醒：`, ...discussWarnings.map((w) => `  - ${w}`)]
            : [])
        ].join("\n")
      });
      this.ctx.store.markInboundDeliveryStatus(
        eventKey,
        "announce",
        "completed",
        { resultRef: threadId },
        this.ctx.nowIso()
      );
    }

    this.ctx.store.appendAuditLog({
      action: isRecovery ? "task_creation_recovered" : "task_created_and_promoted",
      actorType: isRecovery ? "system" : "human",
      actorId: isRecovery ? "coordinator" : frozen.initiatorUserId,
      issueId: readBack.id,
      threadId,
      outcome: "ok",
      detail: {
        projectAlias,
        mode,
        baseSha,
        headSha,
        isRecovery,
        dispatchSummary: dispatchResults.map((r) => ({
          agentId: r.agentId,
          targetIssueId: r.targetIssueId,
          delegatedChildIssueId: r.delegatedChildIssueId,
          strategy: r.strategy,
          requested: r.receipt.requested,
          assigned: r.receipt.assigned,
          accepted: r.receipt.accepted,
          skipped: r.receipt.skipped,
          skipReason: r.receipt.skipReason,
          runningConfirmed: r.receipt.runningConfirmed,
          runId: r.receipt.runId
        }))
      },
      nowIso: this.ctx.nowIso()
    });

    this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "completed", this.ctx.nowIso());

    return {
      result: { ok: true, issueId: readBack.id, threadId },
      replyContent: `[系统摘要] 已创建并启动任务 ${readBack.identifier ?? readBack.id}（项目：${projectAlias}，模式：${mode}），讨论串已就绪。`
    };
  }

  /**
   * R3-11 / R4-04: Recovers incomplete `/task` interactions (`targetKind === "slash_task"`) by
   * strictly verifying the frozen intake identity against current configuration & authorization
   * before reusing persisted `createdThreadId` / `createdIssueId`, promoting, or waking agents.
   */
  async recoverPendingTaskCreations(): Promise<number> {
    const incomplete = this.ctx.store.listPendingTaskCreations(this.ctx.nowIso());
    let recovered = 0;

    for (const ev of incomplete) {
      const leaseOwner = `slash-task-recovery:${randomBytes(4).toString("hex")}`;
      const lease = this.ctx.store.acquireInboundEventLease({
        guildId: ev.guildId,
        channelId: ev.channelId,
        messageId: ev.messageId,
        authorId: ev.authorDiscordUserId,
        content: ev.content,
        hasFullContent: true,
        receivedByBot: ev.receivedByBot ?? "paperclip",
        leaseOwner,
        targetKind: "slash_task",
        // Always use the latest persisted payload from the transaction, never a stale scan.
        nowIso: this.ctx.nowIso()
      });

      if (lease.outcome !== "acquired") {
        continue;
      }

      let payload: SlashTaskRecoveryPayload | null = null;
      if (lease.event.interactionPayloadJson) {
        try {
          const parsed = JSON.parse(
            lease.event.interactionPayloadJson
          ) as Partial<SlashTaskRecoveryPayload>;
          if (
            parsed &&
            typeof parsed.projectAlias === "string" &&
            (parsed.mode === "discuss" || parsed.mode === "develop" || parsed.mode === "review") &&
            typeof parsed.request === "string" &&
            typeof parsed.userId === "string" &&
            typeof parsed.guildId === "string" &&
            typeof parsed.channelId === "string" &&
            typeof parsed.interactionId === "string"
          ) {
            payload = parsed as SlashTaskRecoveryPayload;
          }
        } catch {
          payload = null;
        }
      }

      if (!payload || payload.userId !== ev.authorDiscordUserId ||
          payload.guildId !== ev.guildId || payload.channelId !== ev.channelId ||
          "ix:" + payload.interactionId !== ev.messageId) {
        this.finalizeRejectedSlashTaskRecovery({
          eventKey: lease.eventKey,
          leaseOwner,
          issueId: lease.event.createdIssueId,
          threadId: lease.event.createdThreadId,
          authorId: ev.authorDiscordUserId,
          status: "missing_frozen_identity",
          reason: "invalid_slash_task_payload"
        });
        continue;
      }

      try {
        const staged = await this.executeStagedSlashTask({
          eventKey: lease.eventKey,
          leaseOwner,
          payload,
          existingCreatedThreadId: lease.event.createdThreadId,
          existingCreatedIssueId: lease.event.createdIssueId,
          isRecovery: true
        });
        if (staged.result.ok) {
          recovered += 1;
        }
      } catch (err) {
        const safeErr = formatSafeInternalError(err);
        this.ctx.store.appendAuditLog({
          action: "slash_task_recovery_failed",
          actorType: "system",
          actorId: "coordinator",
          issueId: lease.event.createdIssueId,
          threadId: lease.event.createdThreadId,
          outcome: "transient_error",
          detail: { eventKey: lease.eventKey, error: safeErr },
          nowIso: this.ctx.nowIso()
        });
        this.ctx.store.releaseInboundEventLease(
          lease.eventKey,
          leaseOwner,
          "failed",
          this.ctx.nowIso(),
          safeErr
        );
      }
    }

    return recovered;
  }

  private verifyCreatedIssueBeforePromote(
    issue: PaperclipIssue,
    mode: TaskMode,
    frozen: FrozenSlashTaskIdentity
  ): string[] {
    const errors: string[] = [];
    const expectedCompanyId = frozen.companyId;
    const expectedProjectId = frozen.projectId;
    const expectedReviewerId = frozen.reviewerAgentId;

    if (issue.companyId !== expectedCompanyId) {
      errors.push(`companyId mismatch: expected ${expectedCompanyId}, got ${issue.companyId}`);
    }
    if (issue.projectId !== expectedProjectId) {
      errors.push(
        `projectId mismatch: expected ${expectedProjectId}, got ${String(issue.projectId)}`
      );
    }
    if (issue.status !== "backlog") {
      errors.push(`expected unstarted status "backlog", got "${issue.status}"`);
    }

    if (mode === "review" && issue.assigneeAgentId !== expectedReviewerId) {
      errors.push("Reviewer assignment changed before promotion");
    }
    if (mode === "develop") {
      if (issue.assigneeAgentId !== frozen.developerAgentId) {
        errors.push("Developer assignment changed before promotion");
      }
      const policy = issue.executionPolicy;
      if (!policy) {
        errors.push("missing executionPolicy on read-back");
      } else {
        if (policy.maxReviewRounds !== 3) {
          errors.push(`expected maxReviewRounds === 3, got ${String(policy.maxReviewRounds)}`);
        }
        if (policy.commentRequired !== true) {
          errors.push("expected executionPolicy.commentRequired === true");
        }
        if (policy.mode !== "normal" || policy.stages.length !== 2 ||
            policy.stages[0]?.type !== "review" || policy.stages[1]?.type !== "approval" ||
            policy.stages.some(s => s.approvalsNeeded !== 1 || s.participants.length !== 1)) {
          errors.push("Unexpected stage order, mode or approval quorum");
        }
        const hasReviewerStage = policy.stages.some(
          (s) =>
            s.type === "review" &&
            s.participants.some((p) => p.type === "agent" && p.agentId === expectedReviewerId)
        );
        if (!hasReviewerStage) {
          errors.push("executionPolicy missing review stage bound to project defaultReviewerAgentId");
        }
        const hasHumanApprovalStage = policy.stages.some(
          (s) =>
            s.type === "approval" &&
            s.participants.some((p) => p.type === "user" && Boolean(p.userId) && p.userId === frozen.initiatorPaperclipUserId)
        );
        if (!hasHumanApprovalStage) {
          errors.push("executionPolicy missing human approval stage with verified Paperclip userId");
        }
      }

      // Critical Paperclip v2026.1221.0 invariant (#16): 3rd rejection only escalates if human owner is non-null!
      if (!issue.responsibleUserId && !issue.createdByUserId) {
        errors.push(
          "both responsibleUserId and createdByUserId are null; 3rd review rejection would NOT escalate to human (A06)"
        );
      }
    }

    return errors;
  }

  private async handleNoteCommand(
    interaction: DiscordSlashCommandInteraction
  ): Promise<InteractionHandleResult> {
    const content = String(interaction.options.content ?? "").trim();
    const humanPaperclipUserId =
      this.ctx.config.discord.humanUserMap?.[interaction.userId]?.paperclipUserId ?? "unmapped";

    return this.runBoundThreadCommand(
      interaction,
      {
        ephemeral: true,
        phase: "slash_note",
        precheck: () =>
          content ? null : { reason: "empty_note", content: "[系统摘要] 补充内容不能为空。" }
      },
      async ({ binding, issue }) => {
        const museId = this.ctx.config.bots.muse?.paperclipAgentId;
        if (museId && (binding.discussParticipants.includes(museId) || issue.assigneeAgentId === museId)) {
          return {
            result: { ok: false, reason: "muse_research_only" },
            response: { content: "[系统摘要] 请在主频道单独 @Muse 发起新的脱敏简报。", ephemeral: true }
          };
        }
        const safeContent = redactText(content).text;
        const cursor = this.ctx.store.getIssueCursor(binding.rootIssueId);
        try {
          await this.ctx.postCommentWithCursorRetry(binding.rootIssueId, {
            body: `[Discord 人工补充 (/note) | discordUser:${interaction.userId} | paperclipUser:${humanPaperclipUserId}]\n${safeContent}`,
            idempotencyKey: `note-ix:${interaction.interactionId}`,
            afterCommentId: cursor?.lastCommentId ?? "none",
            labels: {
              pdt_source: "discord_human",
              discord_user_id: interaction.userId
            }
          });
        } catch (err) {
          if (this.ctx.isPausedCommentConflictError(err)) {
            return {
              result: {
                ok: false,
                reason: "paperclip_comment_409_paused",
                issueId: binding.rootIssueId,
                threadId: binding.threadId
              },
              response: {
                content:
                  "[系统摘要] 当前任务可能处于暂停状态，`/note` 写入被 Paperclip 拒绝（HTTP 409）。请先确认状态或执行 `/resume`。",
                ephemeral: true
              }
            };
          }
          throw err;
        }

        this.ctx.store.appendAuditLog({
          action: "note_command_recorded",
          actorType: "human",
          actorId: interaction.userId,
          issueId: binding.rootIssueId,
          threadId: binding.threadId,
          outcome: "ok",
          detail: {},
          nowIso: this.ctx.nowIso()
        });

        return {
          result: { ok: true, issueId: binding.rootIssueId, threadId: binding.threadId },
          response: {
            content: `[系统摘要] 已将人工补充写入任务 ${binding.rootIssueIdentifier ?? binding.rootIssueId}（不会批准任务或创建新任务）。`,
            ephemeral: true
          }
        };
      }
    );
  }

  private async handleStatusCommand(
    interaction: DiscordSlashCommandInteraction
  ): Promise<InteractionHandleResult> {
    return this.runBoundThreadCommand(
      interaction,
      { ephemeral: false, phase: "slash_status" },
      async ({ binding, issue }) => {
        const rawTreeState = await this.ctx.paperclip.getTreeControlState(binding.rootIssueId);
        const treeState = normalizeTreeControlState(rawTreeState, binding.rootIssueId);
        const cursor = this.ctx.store.getIssueCursor(binding.rootIssueId);
        const outbox = this.ctx.store.listOutboxForThread(binding.threadId);

        const pendingCount = outbox.filter(
          (o) => o.status === "pending" || o.status === "in_flight"
        ).length;
        const unknownCount = outbox.filter((o) => o.status === "delivery_unknown").length;
        const deadLetterCount = outbox.filter((o) => o.status === "dead_letter").length;

        const botStatuses = this.ctx.discord.getAllBotStatuses();
        const botSummary = botStatuses
          .map((b) => `${b.role}:${b.enabled ? b.state : "disabled"}`)
          .join(", ");

        const runnerSummary = treeState.runnerHealth
          ? Object.entries(treeState.runnerHealth)
              .map(([k, v]) => `${k}:${v.status}`)
              .join(", ")
          : "未验证（Paperclip 未返回 Runner 健康详情）";

        const executorId = issue.assigneeAgentId ?? binding.developerAgentId ?? "未分配";
        const reviewerId = binding.reviewerAgentId ?? "无";
        const reviewRounds = issue.executionState?.changesRequestedCount ?? 0;
        const maxRounds = issue.executionPolicy?.maxReviewRounds ?? "N/A";

        const holdTargetId =
          treeState.holdRootIssueId ??
          treeState.activePauseHold?.rootIssueId ??
          treeState.activePauseHold?.issueId ??
          null;
        const isAncestorHold =
          treeState.paused &&
          Boolean(holdTargetId) &&
          (treeState.isRootHold === false || holdTargetId !== binding.rootIssueId);

        let pauseHoldLabel = "否";
        if (treeState.paused) {
          if (isAncestorHold && holdTargetId && holdTargetId !== binding.rootIssueId) {
            const ancestorScope = await this.verifyAncestorHoldScope(
              interaction,
              binding,
              holdTargetId,
              "slash_status_ancestor_hold"
            );
            pauseHoldLabel =
              ancestorScope.status === "authorized"
                ? `是（继承自祖先任务 \`${holdTargetId}\`，holdId: \`${treeState.activeHoldId ?? "unknown"}\`）`
                : ancestorScope.status === "out_of_scope"
                  ? "是（继承自受控作用域外祖先挂起，详情已隐藏）"
                  : "是（继承自祖先任务，祖先作用域暂不可核验）";
          } else {
            pauseHoldLabel = `是（根任务挂起，holdId: \`${treeState.activeHoldId ?? "unknown"}\`）`;
          }
        }

        const unverifiedItems: string[] = [];
        if (!treeState.runnerHealth) unverifiedItems.push("Runner 实时健康");
        if (!this.ctx.config.muse.enabled) unverifiedItems.push("Muse（默认禁用）");
        if (!binding.candidateHeadSha) unverifiedItems.push("候选提交 SHA");

        // DESIGN.md §1: Never show fabricated completion percentages!
        const statusText = [
          `[系统摘要] **任务状态 · ${issue.identifier ?? issue.id}**`,
          `- 状态：\`${issue.status}\`（暂停挂起：${pauseHoldLabel}，模式：\`${binding.mode}\`）`,
          ...(binding.mode === "discuss" ? [
            `- 讨论：第 ${binding.discussRound}/${this.ctx.config.reliability.maxDiscussRounds} 轮，${binding.status === "awaiting_approval" ? "自动讨论已停止，等待人工审阅" : binding.status}`,
            `- 参与者：${binding.discussParticipants.map(id => findBotByAgentId(this.ctx.config, id)?.role ?? "未知").join("、")}，已送达 ${new Set(outbox.filter(r => r.status === "sent" && r.botRole !== "paperclip").map(r => r.commentId)).size} 条共享评论`
          ] : []),
          `- 执行人：\`${executorId}\` · 审查人：\`${reviewerId}\``,
          `- 返工轮次：${reviewRounds} / ${maxRounds}${issue.executionState?.escalatedToUserId ? `（已升级至人工：${issue.executionState.escalatedToUserId}）` : ""}`,
          `- 候选版本：base=\`${binding.candidateBaseSha ?? "未提供"}\` -> head=\`${binding.candidateHeadSha ?? "未提供"}\`（已审查：\`${binding.reviewedHeadSha ?? "未记录"}\`）`,
          `- 最近同步游标：comment=\`${cursor?.lastCommentId ?? "无"}\`（重扫：${cursor?.lastRescanAt ?? "未执行"}）`,
          `- 待处理出站：pending=${pendingCount}, delivery_unknown=${unknownCount}, dead_letter=${deadLetterCount}`,
          `- Discord 网关连接（仅代表网关在线）：${botSummary}`,
          `- Runner 健康：${runnerSummary}`,
          `- 未验证项：${unverifiedItems.length > 0 ? unverifiedItems.join("、") : "无"}`
        ].join("\n");

        return {
          result: { ok: true, issueId: binding.rootIssueId, threadId: binding.threadId },
          response: { content: statusText, ephemeral: false }
        };
      }
    );
  }

  private async handlePauseCommand(
    interaction: DiscordSlashCommandInteraction
  ): Promise<InteractionHandleResult> {
    const reason = interaction.options.reason
      ? redactText(String(interaction.options.reason)).text
      : "Paused via Discord /pause";

    return this.runBoundThreadCommand(
      interaction,
      { ephemeral: false, phase: "slash_pause" },
      async ({ binding }) => {
        const hold = await this.ctx.paperclip.pauseIssueTree(binding.rootIssueId, reason);

        // P1-05: Read back live tree control state to inspect root vs inherited ancestor hold
        let resolvedState: NormalizedTreeControlState | null = null;
        try {
          const rawState = await this.ctx.paperclip.getTreeControlState(binding.rootIssueId);
          resolvedState = normalizeTreeControlState(rawState, binding.rootIssueId);
        } catch {
          resolvedState = null;
        }

        const effectiveHoldId = resolvedState?.activeHoldId || hold.holdId;
        const isRootHold = resolvedState?.isRootHold ?? true;
        const holdRootIssueId = resolvedState?.holdRootIssueId ?? binding.rootIssueId;
        const isAncestorHold =
          isRootHold === false &&
          Boolean(holdRootIssueId) &&
          holdRootIssueId !== binding.rootIssueId;

        this.ctx.store.updateThreadBindingState(
          binding.threadId,
          { status: "paused", activeHoldId: effectiveHoldId || null },
          this.ctx.nowIso()
        );

        let holdScopeText = `根任务挂起（根挂起任务：\`${holdRootIssueId}\`，\`isRootHold=true\`）`;
        if (isAncestorHold) {
          const ancestorScope = await this.verifyAncestorHoldScope(
            interaction,
            binding,
            holdRootIssueId,
            "slash_pause_ancestor_hold"
          );
          holdScopeText =
            ancestorScope.status === "authorized"
              ? `继承自祖先任务（根挂起任务：\`${holdRootIssueId}\`，\`isRootHold=false\`）`
              : "继承自受控作用域外祖先挂起（详情已隐藏）";
        }

        const text = [
          `[系统摘要] 任务 ${binding.rootIssueIdentifier ?? binding.rootIssueId} 已暂停后续派发（holdId: \`${effectiveHoldId}\`）。`,
          `- 挂起层级：${holdScopeText}`,
          `- 已请求停止运行：${hold.requestedRuns.length > 0 ? hold.requestedRuns.join(", ") : "无"}`,
          `- 已确认停止运行：${hold.confirmedStoppedRuns.length > 0 ? hold.confirmedStoppedRuns.join(", ") : "无"}`,
          `- 远端状态未知运行：${hold.unknownRuns.length > 0 ? hold.unknownRuns.join(", ") : "无"}`,
          `- 评论同步：已保留只读出站同步。`
        ].join("\n");

        this.ctx.store.appendAuditLog({
          action: "task_paused",
          actorType: "human",
          actorId: interaction.userId,
          issueId: binding.rootIssueId,
          threadId: binding.threadId,
          outcome: "paused",
          detail: {
            holdId: effectiveHoldId,
            isRootHold,
            holdRootIssueId,
            requestedRuns: hold.requestedRuns,
            confirmedStoppedRuns: hold.confirmedStoppedRuns,
            unknownRuns: hold.unknownRuns
          },
          nowIso: this.ctx.nowIso()
        });

        return {
          result: { ok: true, issueId: binding.rootIssueId, threadId: binding.threadId },
          response: { content: text, ephemeral: false }
        };
      }
    );
  }

  private async handleResumeCommand(
    interaction: DiscordSlashCommandInteraction
  ): Promise<InteractionHandleResult> {
    return this.runBoundThreadCommand(
      interaction,
      { ephemeral: false, phase: "slash_resume" },
      async ({ binding }) => {
        // P1-05: Always read live tree-control state (detects external holds & inherited ancestor holds)
        const rawTreeState = await this.ctx.paperclip.getTreeControlState(binding.rootIssueId);
        const treeState = normalizeTreeControlState(rawTreeState, binding.rootIssueId);

        if (
          treeState.executionBlocker &&
          (treeState.executionBlocker.uncertainRunIds?.length ?? 0) > 0
        ) {
          const guidance = [
            `[系统摘要] 拒绝自动恢复：存在状态未确认的旧运行（${treeState.executionBlocker.uncertainRunIds?.join(", ")}），避免重复执行风险。`,
            `- 人工处理路径：请在 Paperclip UI 确认旧运行已停止，或调用 \`POST /api/issues/${binding.rootIssueId}/recovery-actions/confirm-run-stopped\` 后再执行 \`/resume\`。`
          ].join("\n");
          return {
            result: {
              ok: false,
              reason: "blocked_by_uncertain_run",
              issueId: binding.rootIssueId,
              threadId: binding.threadId
            },
            response: { content: guidance, ephemeral: false }
          };
        }

        if (!treeState.paused || !treeState.activeHoldId) {
          if (binding.activeHoldId !== null || binding.status === "paused") {
            this.ctx.store.updateThreadBindingState(
              binding.threadId,
              {
                status: binding.status === "paused" ? "active" : binding.status,
                activeHoldId: null
              },
              this.ctx.nowIso()
            );
          }
          return {
            result: {
              ok: false,
              reason: "no_active_hold",
              issueId: binding.rootIssueId,
              threadId: binding.threadId
            },
            response: {
              content: "[系统摘要] 当前任务没有激活中的暂停挂起（hold）。",
              ephemeral: false
            }
          };
        }

        const holdId = treeState.activeHoldId;
        const holdTargetId =
          treeState.holdRootIssueId ??
          treeState.activePauseHold?.rootIssueId ??
          treeState.activePauseHold?.issueId ??
          binding.rootIssueId;
        const isAncestorHold =
          (treeState.isRootHold === false && Boolean(holdTargetId)) ||
          holdTargetId !== binding.rootIssueId;
        const targetRootId = isAncestorHold ? holdTargetId : binding.rootIssueId;

        // R4-02: Verify inherited ancestor pause-hold target belongs to the same authorized project/company BEFORE releasing!
        if (targetRootId !== binding.rootIssueId) {
          const ancestorScope = await this.verifyAncestorHoldScope(
            interaction,
            binding,
            targetRootId,
            "slash_resume_ancestor_hold"
          );
          if (ancestorScope.status === "out_of_scope") {
            return {
              result: {
                ok: false,
                reason: ancestorScope.reason,
                issueId: binding.rootIssueId,
                threadId: binding.threadId
              },
              response: {
                content: `[系统摘要] 拒绝执行 \`/resume\`：继承暂停挂起的祖先任务不在当前受控项目作用域内（\`${ancestorScope.reason}\`），禁止跨项目解除挂起。`,
                ephemeral: false
              }
            };
          }
          if (ancestorScope.status === "unavailable") {
            throw new Error(`ancestor_scope_check_unavailable: ${ancestorScope.error}`);
          }
        }

        let release;
        try {
          release = await this.ctx.paperclip.releaseIssueTreeHold(targetRootId, holdId, {
            wakeAgents: true
          });
        } catch (err) {
          if (err instanceof PaperclipApiError && err.status === 409) {
            const bodyObj =
              err.body && typeof err.body === "object"
                ? (err.body as Record<string, unknown>)
                : undefined;
            const uncertainRunIds = Array.isArray(bodyObj?.uncertainRunIds)
              ? bodyObj.uncertainRunIds.map(String)
              : [];
            release = {
              released: false,
              holdId,
              wakeRequested: true,
              wokeAgents: false,
              wakeFailures: [],
              runningConfirmed: false,
              blockedByUncertainRun: true,
              uncertainRunIds,
              errorCode: err.errorCode ?? "uncertain_run_state",
              manualGuidance: `请先在 Paperclip UI 核实旧运行已停止，或调用 POST /api/issues/${targetRootId}/recovery-actions/confirm-run-stopped 后再执行 /resume。`
            };
          } else {
            throw err;
          }
        }

        if (!release.released || release.blockedByUncertainRun) {
          const ancestorNote = isAncestorHold
            ? `（挂起继承自祖先任务 \`${targetRootId}\`）`
            : "";
          this.ctx.store.appendAuditLog({
            action: "task_resume_blocked",
            actorType: "human",
            actorId: interaction.userId,
            issueId: binding.rootIssueId,
            threadId: binding.threadId,
            outcome: "uncertain_run_409",
            detail: {
              holdId,
              targetRootId,
              isAncestorHold,
              uncertainRunIds: release.uncertainRunIds ?? []
            },
            nowIso: this.ctx.nowIso()
          });
          return {
            result: {
              ok: false,
              reason: "blocked_by_uncertain_run",
              issueId: binding.rootIssueId,
              threadId: binding.threadId
            },
            response: {
              content: `[系统摘要] 无法安全恢复${ancestorNote}（${release.errorCode ?? "409"}）：${release.manualGuidance ?? `请先在 Paperclip UI 核实旧运行已停止（POST /api/issues/${targetRootId}/recovery-actions/confirm-run-stopped）。`}`,
              ephemeral: false
            }
          };
        }

        this.ctx.store.updateThreadBindingState(
          binding.threadId,
          { status: "active", activeHoldId: null },
          this.ctx.nowIso()
        );

        // P1-05: Explicitly separate release, wake request, wake failures, and unconfirmed runtime
        const wakeRequested = release.wakeRequested ?? true;
        const wakeFailures = release.wakeFailures ?? [];
        const wokeAgents =
          wakeRequested && wakeFailures.length === 0 && release.wokeAgents !== false;
        const runningConfirmed = release.runningConfirmed === true;

        const lines: string[] = [
          isAncestorHold
            ? `[系统摘要] 任务 ${binding.rootIssueIdentifier ?? binding.rootIssueId} 的**祖先挂起**已解除（挂起根任务：\`${targetRootId}\`，holdId：\`${release.holdId}\`）。`
            : `[系统摘要] 任务 ${binding.rootIssueIdentifier ?? binding.rootIssueId} 的暂停挂起已解除（holdId：\`${release.holdId}\`）。`,
          `- 挂起已解除：是（\`released=true\`${isAncestorHold ? `，释放目标为祖先根任务 \`${targetRootId}\`` : ""}）`,
          `- 唤醒已请求：${wakeRequested ? "是（`wakeRequested=true`）" : "否（`wakeRequested=false`）"}`
        ];

        if (wakeFailures.length > 0 || !wokeAgents) {
          lines.push(
            `- 唤醒结果：**Agent 未全部恢复唤醒**（\`wokeAgents=false\`${wakeFailures.length > 0 ? `，失败 ${wakeFailures.length} 项` : ""}，请勿视为全部恢复运行）：`
          );
          for (const failure of wakeFailures) {
            lines.push(`  - \`${failure.issueId}\`: ${redactText(failure.error).text}`);
          }
          if (wakeFailures.length === 0) {
            lines.push("  - Paperclip 返回 `wokeAgents=false`，请人工核查任务与 Agent 唤醒状态。");
          }
        } else {
          lines.push(
            "- 唤醒结果：唤醒请求已受理且无失败回执（`wokeAgents=true`，`wakeFailures=0`）"
          );
        }

        lines.push(
          `- 实际运行状态：**${runningConfirmed ? "已确认运行" : "尚未确认实际运行"}**（\`runningConfirmed=${runningConfirmed}\`，需等待运行回执或通过 \`/status\` 观测）。`
        );

        const auditOutcome = wokeAgents ? "resumed" : "released_with_wake_failures";
        this.ctx.store.appendAuditLog({
          action: "task_resumed",
          actorType: "human",
          actorId: interaction.userId,
          issueId: binding.rootIssueId,
          threadId: binding.threadId,
          outcome: auditOutcome,
          detail: {
            holdId: release.holdId,
            targetRootId,
            isAncestorHold,
            released: true,
            wakeRequested,
            wokeAgents,
            wakeFailures,
            runningConfirmed
          },
          nowIso: this.ctx.nowIso()
        });

        return {
          result: {
            ok: true,
            reason: auditOutcome,
            issueId: binding.rootIssueId,
            threadId: binding.threadId
          },
          response: { content: lines.join("\n"), ephemeral: false }
        };
      }
    );
  }

  // ---------- Human Acceptance Gate (A07 + P1-03 Automatic Polling Trigger) ----------

  async updateCandidateSha(
    threadId: string,
    candidateBaseSha: string | null,
    candidateHeadSha: string
  ): Promise<{ invalidatedChallenges: number }> {
    const binding = this.ctx.store.getThreadBindingByThreadId(threadId);
    if (!binding) {
      throw new Error(`Unknown threadId: ${threadId}`);
    }
    const shaChanged = binding.candidateHeadSha !== candidateHeadSha;
    this.ctx.store.updateThreadBindingState(
      threadId,
      {
        candidateBaseSha,
        candidateHeadSha,
        ...(shaChanged ? { reviewedHeadSha: null, reviewedStageAttemptId: null } : {})
      },
      this.ctx.nowIso()
    );

    let invalidatedChallenges = 0;
    if (shaChanged) {
      invalidatedChallenges = this.ctx.store.invalidateChallengesForIssue(
        binding.rootIssueId,
        "candidate_sha_changed",
        this.ctx.nowIso()
      );
      this.ctx.store.appendAuditLog({
        action: "candidate_sha_updated",
        actorType: "system",
        actorId: "coordinator",
        issueId: binding.rootIssueId,
        threadId,
        outcome: "updated",
        detail: {
          previousHeadSha: binding.candidateHeadSha,
          newHeadSha: candidateHeadSha,
          clearedReviewedHeadSha: binding.reviewedHeadSha ?? null,
          invalidatedChallenges
        },
        nowIso: this.ctx.nowIso()
      });
    }
    return { invalidatedChallenges };
  }

  async reconcilePendingApprovalStage(
    binding: ThreadBinding,
    issue: PaperclipIssue
  ): Promise<ReconcileApprovalStageResult> {
    const nowIso = this.ctx.nowIso();
    const latestBinding =
      this.ctx.store.getThreadBindingByThreadId(binding.threadId) ?? binding;
    const detection = this.ctx.detectPendingHumanApprovalStageDetailed(issue);

    // 1. Stage finished, changed, cancelled, incomplete, or not a pending human approval stage -> invalidate old open cards!
    if (!detection.active) {
      const invalidatedCount = this.ctx.store.invalidateApprovalChallengesForStageChange(
        issue.id,
        null,
        null,
        nowIso,
        detection.reason === "missing_stage_attempt_id"
          ? "missing_stage_attempt_id"
          : "stage_changed_or_completed"
      );
      if (detection.reason === "missing_stage_attempt_id") {
        const rawStageId = issue.executionState?.currentStageId?.trim() || "unknown";
        const { deduplicated } = this.notifyApprovalCardBlocked({
          binding: latestBinding,
          issueId: issue.id,
          eventKey: `sys:approval-missing-attempt:${rawStageId}`,
          content: [
            `[系统摘要] **任务台 · 暂缓发出人工验收卡（缺少阶段尝试 ID）**（${issue.identifier ?? issue.id}）`,
            `- 阶段：\`${rawStageId}\``,
            `- 原因：Paperclip 未返回有效的 \`currentStageAttemptId\`，信息不完整，拒绝发放验收按钮。`
          ].join("\n"),
          auditAction: "approval_card_blocked_missing_attempt",
          auditOutcome: "missing_stage_attempt_id",
          auditDetail: { stageId: rawStageId },
          nowIso
        });
        return {
          posted: false,
          deduplicated,
          invalidatedCount,
          reason: detection.reason
        };
      }
      if (invalidatedCount > 0) {
        this.ctx.store.appendAuditLog({
          action: "approval_challenges_invalidated_on_sync",
          actorType: "system",
          actorId: "coordinator",
          issueId: issue.id,
          threadId: latestBinding.threadId,
          outcome: detection.reason,
          detail: { invalidatedCount },
          nowIso
        });
      }
      return {
        posted: false,
        invalidatedCount,
        reason: detection.reason
      };
    }

    const { stageId, stageAttemptId, targetPaperclipUserId } = detection.active;

    // 2. Invalidate any open challenges from previous stages/attempts or expired TTL
    let invalidatedCount = this.ctx.store.invalidateApprovalChallengesForStageChange(
      issue.id,
      stageId,
      stageAttemptId,
      nowIso,
      "stage_changed_or_completed"
    );

    // 3. R2-01 / R4-02: Require live verified project/company scope & repoAlias
    const scopeCheck = await this.ctx.verifyLiveIssueScope(latestBinding, {
      issue,
      allowTerminal: true,
      requireRepoAlias: true
    });
    if (scopeCheck.status === "unavailable") {
      return {
        posted: false,
        deduplicated: false,
        invalidatedCount,
        reason: "scope_check_unavailable"
      };
    }
    if (scopeCheck.status === "out_of_scope") {
      invalidatedCount += this.ctx.store.invalidateChallengesForIssue(
        issue.id,
        scopeCheck.reason,
        nowIso
      );
      if (scopeCheck.reason === "missing_repo_alias" || scopeCheck.reason === "repo_alias_mismatch") {
        const { deduplicated } = this.notifyApprovalCardBlocked({
          binding: latestBinding,
          issueId: issue.id,
          eventKey: `sys:approval-invalid-repo:${stageId}:${stageAttemptId}:${scopeCheck.reason}`,
          content: [
            `[系统摘要] **任务台 · 暂缓发出人工验收卡（项目/仓库绑定信息不完整）**（${issue.identifier ?? issue.id}）`,
            `- 阶段：\`${stageId}\` · 尝试：\`${stageAttemptId}\``,
            `- 原因：受控项目仓库绑定校验未通过（\`${scopeCheck.reason}\`）。`
          ].join("\n"),
          auditAction: "approval_card_blocked_invalid_repo",
          auditOutcome: scopeCheck.reason,
          auditDetail: { stageId, stageAttemptId },
          nowIso
        });
        return {
          posted: false,
          deduplicated,
          invalidatedCount,
          reason: scopeCheck.reason
        };
      }
      this.ctx.store.appendAuditLog({
        action: "inbound_scope_violation",
        actorType: "system",
        actorId: "coordinator",
        issueId: issue.id,
        threadId: latestBinding.threadId,
        outcome: scopeCheck.reason,
        detail: {
          phase: "reconcile_approval_stage",
          stageId,
          stageAttemptId,
          expectedCompanyId: latestBinding.companyId,
          expectedProjectId: latestBinding.projectId,
          actualCompanyId: scopeCheck.issue?.companyId ?? null,
          actualProjectId: scopeCheck.issue?.projectId ?? null
        },
        nowIso
      });
      return {
        posted: false,
        invalidatedCount,
        reason: scopeCheck.reason
      };
    }

    // 4. Require trusted candidate SHA extracted from verified root-developer handoff comment
    const candidateSha = latestBinding.candidateHeadSha?.trim() ?? null;
    if (!candidateSha || !GIT_SHA_RE.test(candidateSha)) {
      invalidatedCount += this.ctx.store.invalidateChallengesForIssue(
        issue.id,
        "missing_candidate_sha",
        nowIso
      );
      const { deduplicated } = this.notifyApprovalCardBlocked({
        binding: latestBinding,
        issueId: issue.id,
        eventKey: `sys:approval-missing-sha:${stageId}:${stageAttemptId}`,
        content: [
          `[系统摘要] **任务台 · 暂缓发出人工验收卡**（${issue.identifier ?? issue.id}）`,
          `- 阶段：\`${stageId}\` · 尝试：\`${stageAttemptId}\``,
          `- 原因：尚未同步到受信任的候选提交 \`head_sha\`，禁止在缺少候选提交 SHA 时发放验收按钮。`,
          `- 请开发者补充包含 \`base_sha=... head_sha=...\` 的共享交接评论后，系统将自动补发验收卡片。`
        ].join("\n"),
        auditAction: "approval_card_blocked_missing_sha",
        auditOutcome: "missing_trusted_candidate_sha",
        auditDetail: { stageId, stageAttemptId },
        nowIso
      });
      return {
        posted: false,
        deduplicated,
        invalidatedCount,
        reason: "missing_trusted_candidate_sha"
      };
    }

    // 5. R4-01: Verify formal live review approval provenance (zero prose regex!)
    const evidence = await this.ctx.verifyLiveReviewApprovalEvidence({
      binding: latestBinding,
      issue,
      requireCandidateSha: candidateSha,
      requireStageId: stageId,
      requireStageAttemptId: stageAttemptId
    });
    if (evidence.status === "unavailable") {
      return {
        posted: false,
        deduplicated: false,
        invalidatedCount,
        reason: "live_evidence_unavailable"
      };
    }
    if (evidence.status === "retracted_handoff") {
      const cleared = this.ctx.store.clearReviewedHandoffState(
        latestBinding.threadId,
        "handoff_retracted",
        nowIso
      );
      invalidatedCount += cleared.invalidatedChallenges;
      return {
        posted: false,
        invalidatedCount,
        reason: "handoff_retracted"
      };
    }
    if (evidence.status !== "verified") {
      if (evidence.status === "superseded_handoff") {
        invalidatedCount += this.applySupersededHandoffUpdate({
          binding: latestBinding,
          issue,
          stageAttemptId,
          latestCandidateBaseSha: evidence.latestCandidateBaseSha,
          latestCandidateHeadSha: evidence.latestCandidateHeadSha,
          latestHandoffCommentId: evidence.latestHandoffCommentId,
          latestHandoffCreatedAt: evidence.latestHandoffCreatedAt,
          invalidateStageAttemptId: evidence.invalidateStageAttemptId,
          detectedAtClick: false,
          nowIso
        });
      }

      if (latestBinding.reviewedHeadSha !== null) {
        this.ctx.store.recordReviewedHandoff(
          latestBinding.threadId,
          { reviewedHeadSha: null },
          nowIso
        );
      }

      const isRetracted = evidence.status === "retracted_approval";
      const invReason = isRetracted ? "review_approval_retracted" : "candidate_sha_unreviewed";
      invalidatedCount += this.ctx.store.invalidateChallengesForIssue(issue.id, invReason, nowIso);

      if (isRetracted) {
        this.ctx.store.appendAuditLog({
          action: "review_approval_retracted_invalidated",
          actorType: "system",
          actorId: "coordinator",
          issueId: issue.id,
          threadId: latestBinding.threadId,
          outcome: "invalidated",
          detail: {
            candidateHeadSha: candidateSha,
            handoffCommentId: latestBinding.handoffCommentId ?? null,
            stageId,
            stageAttemptId,
            invalidatedReviewedStageAttemptId: evidence.invalidateStageAttemptId ?? stageAttemptId,
            reason: evidence.reason
          },
          nowIso
        });
        return {
          posted: false,
          invalidatedCount,
          reason: "review_approval_retracted"
        };
      }

      const displayCandidateSha = evidence.latestCandidateHeadSha ?? candidateSha;
      const { deduplicated } = this.notifyApprovalCardBlocked({
        binding: latestBinding,
        issueId: issue.id,
        eventKey: `sys:approval-rereview-required:${stageId}:${stageAttemptId}:${displayCandidateSha}`,
        content: [
          `[系统摘要] **任务台 · 暂缓发出人工验收卡（新候选提交需重新审查）**（${issue.identifier ?? issue.id}）`,
          `- 阶段：\`${stageId}\` · 尝试：\`${stageAttemptId}\` · 仓库：\`${scopeCheck.repoAlias}\``,
          `- 当前候选提交：\`${displayCandidateSha}\` · 已审查提交：\`未记录\``,
          `- 原因：候选提交在审查后已变更或尚未完成对应版本的独立审查，**禁止在未重新审查新提交前发放人工验收按钮**。`,
          `- 请独立审查者完成对 \`${displayCandidateSha}\` 的重新审查并批准后，系统再自动发出验收卡。`
        ].join("\n"),
        auditAction: "approval_card_blocked_unreviewed_sha",
        auditOutcome: "candidate_sha_requires_rereview",
        auditDetail: {
          stageId,
          stageAttemptId,
          candidateSha: displayCandidateSha,
          handoffCommentId: evidence.latestHandoffCommentId ?? latestBinding.handoffCommentId ?? null,
          invalidatedReviewedStageAttemptId:
            evidence.status === "unverified" ? (evidence.invalidateStageAttemptId ?? null) : null,
          evidenceStatus: evidence.status,
          evidenceReason: evidence.reason,
          repoAlias: scopeCheck.repoAlias
        },
        nowIso
      });
      return {
        posted: false,
        deduplicated,
        invalidatedCount,
        reason: "candidate_sha_requires_rereview"
      };
    }

    if (!evidence.alreadyRecorded) {
      this.ctx.store.recordReviewedHandoff(
        latestBinding.threadId,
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
    }

    // 6. Resolve authorized human approver strictly via allowlisted humanUserMap (zero impersonation!)
    const authorizedApprover = this.resolveAuthorizedHumanApprover(targetPaperclipUserId);
    if (!authorizedApprover) {
      invalidatedCount += this.ctx.store.invalidateChallengesForIssue(
        issue.id,
        "unmapped_human_approver",
        nowIso
      );
      const uiBase = this.getPaperclipUiBaseUrl();
      const issueUrl = this.buildIssueUrl(issue.id);
      const { deduplicated } = this.notifyApprovalCardBlocked({
        binding: latestBinding,
        issueId: issue.id,
        eventKey: `sys:approval-unmapped-human:${stageId}:${stageAttemptId}:${candidateSha}`,
        content: [
          `[系统摘要] **任务台 · 等待人工验收（无 Discord 授权映射，仅限 Paperclip 本人签核）**（${issue.identifier ?? issue.id}）`,
          `- 阶段：\`${stageId}\` · 尝试：\`${stageAttemptId}\` · 候选 SHA：\`${candidateSha}\``,
          `- 目标 Paperclip 审批人：\`${targetPaperclipUserId ?? "未指定"}\` 未绑定至白名单 Discord 成员，**已关闭 Discord 按钮，禁止代签**。`,
          `- 请本人登录 Paperclip 完成验收：${issueUrl}`,
          `- 若遇 Web UI 审批死锁（Issue #25976），请使用本人独立凭据调用 \`PATCH ${uiBase}/api/issues/${issue.id}\`（携带 \`expectedExecutionStageId="${stageId}"\` 与 \`expectedExecutionStageAttemptId="${stageAttemptId}"\`）。`,
          `- 权限边界：验收不授予 push / merge / release / deploy 权限。`
        ].join("\n"),
        auditAction: "approval_card_blocked_unmapped_human",
        auditOutcome: "no_authorized_human_mapping",
        auditDetail: {
          stageId,
          stageAttemptId,
          candidateSha,
          targetPaperclipUserId,
          issueUrl
        },
        nowIso
      });
      return {
        posted: false,
        deduplicated,
        invalidatedCount,
        reason: "no_authorized_human_mapping"
      };
    }

    // 7. Invalidate any stale open challenges whose candidateSha, approver, or decision changed
    const openChallenges = this.ctx.store.listOpenApprovalChallengesForIssue(issue.id);
    for (const ch of openChallenges) {
      if (ch.candidateSha !== candidateSha) {
        if (this.ctx.store.invalidateApprovalChallenge(ch.nonce, "candidate_sha_changed", nowIso)) {
          invalidatedCount += 1;
        }
      } else if (ch.discordUserId !== authorizedApprover.discordUserId) {
        if (this.ctx.store.invalidateApprovalChallenge(ch.nonce, "approver_changed", nowIso)) {
          invalidatedCount += 1;
        }
      } else if ((ch.reviewedDecisionId ?? null) !== (evidence.decisionId ?? null)) {
        if (this.ctx.store.invalidateApprovalChallenge(ch.nonce, "decision_changed", nowIso)) {
          invalidatedCount += 1;
        }
      }
    }

    // 8. Durable SQLite dedupe across polling ticks & process restarts
    const existing = this.ctx.store.findActiveApprovalChallengeForStage({
      issueId: issue.id,
      stageId,
      stageAttemptId,
      candidateSha,
      reviewedDecisionId: evidence.decisionId,
      discordUserId: authorizedApprover.discordUserId,
      nowIso
    });
    if (existing) {
      return {
        posted: false,
        deduplicated: true,
        invalidatedCount,
        reason: "already_active_for_stage",
        messageId: existing.discordMessageId ?? undefined,
        challengeNonce: existing.nonce
      };
    }

    // 9. Do not fail the sync loop if Paperclip Bot is currently offline/attention; retry next tick
    const paperclipStatus = this.ctx.discord.getBotStatus("paperclip");
    if (paperclipStatus.state === "disconnected" || paperclipStatus.state === "attention") {
      return {
        posted: false,
        deduplicated: false,
        invalidatedCount,
        reason: "paperclip_bot_unavailable"
      };
    }

    // 10. Emit approval card automatically and persist Discord message ID on both nonces
    const postedCard = await this.emitApprovalCard({
      binding: latestBinding,
      issue,
      repoAlias: scopeCheck.repoAlias,
      approverDiscordUserId: authorizedApprover.discordUserId,
      approverPaperclipUserId: authorizedApprover.paperclipUserId,
      stageId,
      stageAttemptId,
      candidateSha,
      reviewedDecisionId: evidence.decisionId,
      createdBySync: true
    });

    return {
      posted: true,
      deduplicated: false,
      invalidatedCount,
      reason: "posted",
      messageId: postedCard.messageId,
      approveNonce: postedCard.approveNonce,
      requestChangesNonce: postedCard.requestChangesNonce,
      challengeNonce: postedCard.approveNonce
    };
  }

  async postApprovalCard(params: PostApprovalCardParams): Promise<ApprovalCardResult> {
    const binding = this.ctx.store.getThreadBindingByThreadId(params.threadId);
    if (!binding) {
      throw new Error(`No thread binding found for thread ${params.threadId}`);
    }
    if (!this.ctx.config.discord.allowedHumanDiscordUserIds.includes(params.approverDiscordUserId)) {
      throw new Error(`Approver Discord user ${params.approverDiscordUserId} is not allowlisted`);
    }
    const humanMapping = this.ctx.config.discord.humanUserMap?.[params.approverDiscordUserId];
    if (!humanMapping?.paperclipUserId) {
      throw new Error(
        `Approver Discord user ${params.approverDiscordUserId} lacks verified Paperclip user mapping`
      );
    }

    const scopeCheck = await this.ctx.verifyLiveIssueScope(binding, {
      allowTerminal: true,
      requireRepoAlias: true
    });
    if (scopeCheck.status !== "authorized") {
      const reason =
        scopeCheck.status === "out_of_scope" ? scopeCheck.reason : "scope_check_unavailable";
      throw new Error(`Cannot issue approval card: ${reason}`);
    }
    const issue = scopeCheck.issue;

    const stageDetection = this.ctx.detectPendingHumanApprovalStageDetailed(issue);
    if (!stageDetection.active) {
      throw new Error(
        `Issue ${issue.id} has no active pending human approval stage/attempt (${stageDetection.reason})`
      );
    }
    const { stageId, stageAttemptId } = stageDetection.active;

    const candidateSha = params.candidateSha ?? binding.candidateHeadSha;
    if (!candidateSha || !GIT_SHA_RE.test(candidateSha)) {
      throw new Error("Valid candidate commit SHA is required before issuing approval card");
    }
    if (params.candidateSha && params.candidateSha !== binding.candidateHeadSha) {
      await this.updateCandidateSha(binding.threadId, binding.candidateBaseSha, params.candidateSha);
    }

    const updatedBinding =
      this.ctx.store.getThreadBindingByThreadId(binding.threadId) ?? binding;

    return this.emitApprovalCard({
      binding: updatedBinding,
      issue,
      repoAlias: scopeCheck.repoAlias,
      approverDiscordUserId: params.approverDiscordUserId,
      approverPaperclipUserId: humanMapping.paperclipUserId,
      stageId,
      stageAttemptId,
      candidateSha,
      reviewedDecisionId: updatedBinding.reviewedDecisionId ?? null,
      createdBySync: Boolean(params.createdBySync)
    });
  }

  private async emitApprovalCard(params: {
    binding: ThreadBinding;
    issue: PaperclipIssue;
    repoAlias: string;
    approverDiscordUserId: string;
    approverPaperclipUserId: string;
    stageId: string;
    stageAttemptId: string;
    candidateSha: string;
    reviewedDecisionId?: string | null;
    createdBySync: boolean;
  }): Promise<ApprovalCardResult> {
    const {
      binding,
      issue,
      repoAlias,
      approverDiscordUserId,
      approverPaperclipUserId,
      stageId,
      stageAttemptId,
      candidateSha,
      reviewedDecisionId,
      createdBySync
    } = params;

    const nowMs = this.ctx.nowMs();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(
      nowMs + this.ctx.config.reliability.approvalTtlSeconds * 1000
    ).toISOString();

    const approveNonce = randomBytes(16).toString("hex");
    const requestChangesNonce = randomBytes(16).toString("hex");

    const actions: Array<{ nonce: string; action: ApprovalAction }> = [
      { nonce: approveNonce, action: "approve" },
      { nonce: requestChangesNonce, action: "request_changes" }
    ];

    for (const item of actions) {
      this.ctx.store.createApprovalChallenge({
        nonce: item.nonce,
        discordUserId: approverDiscordUserId,
        paperclipUserId: approverPaperclipUserId,
        issueId: issue.id,
        threadId: binding.threadId,
        stageId,
        stageAttemptId,
        action: item.action,
        candidateSha,
        reviewedDecisionId: reviewedDecisionId ?? null,
        expiresAt,
        createdBySync,
        nowIso
      });
    }

    const components: DiscordActionRowComponent[] = [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 3,
            label: "确认验收通过",
            custom_id: `pdt:approval:${approveNonce}`
          },
          {
            type: 2,
            style: 4,
            label: "要求修改（退回）",
            custom_id: `pdt:approval:${requestChangesNonce}`
          }
        ]
      }
    ];

    const issueUrl = this.buildIssueUrl(issue.id);
    const cardText = [
      `[系统摘要] **任务台 · 等待人工验收**（${issue.identifier ?? issue.id}）`,
      `- 项目/仓库：\`${binding.projectAlias}\`（\`${repoAlias}\`）`,
      `- 阶段：\`${stageId}\` · 尝试：\`${stageAttemptId}\``,
      `- 绑定候选提交 SHA：\`${candidateSha}\``,
      `- 授权验收人：Discord \`${approverDiscordUserId}\` -> Paperclip \`${approverPaperclipUserId}\``,
      `- 有效期至：\`${expiresAt}\`（一次性校验，候选提交或阶段变更自动作废）`,
      `- 认证入口：本人可登录 Paperclip UI 签核（${issueUrl}）；未配置本人独立凭据时点击按钮将输出安全签核与 #25976 API 引导，**禁止管理员/Bot 代签**。`,
      `- **权限边界**：任务验收仅确认当前阶段，**不授予推送（push）、合并（merge）、发布（release）或部署（deploy）权限**。`
    ].join("\n");

    let postedId: string;
    try {
      const posted = await this.ctx.discord.postMessage("paperclip", binding.threadId, {
        content: cardText,
        components
      });
      postedId = posted.id;
    } catch (err) {
      // Roll back open challenges so a transient Discord send failure never blocks future sync retries
      const rollbackIso = this.ctx.nowIso();
      this.ctx.store.invalidateApprovalChallenge(approveNonce, "discord_post_failed", rollbackIso);
      this.ctx.store.invalidateApprovalChallenge(
        requestChangesNonce,
        "discord_post_failed",
        rollbackIso
      );
      throw err;
    }

    this.ctx.store.recordApprovalCardMessageId(approveNonce, postedId);
    this.ctx.store.recordApprovalCardMessageId(requestChangesNonce, postedId);
    this.ctx.store.updateThreadBindingState(
      binding.threadId,
      { status: "awaiting_approval" },
      nowIso
    );
    this.ctx.store.appendAuditLog({
      action: "approval_card_posted",
      actorType: "system",
      actorId: "coordinator",
      issueId: issue.id,
      threadId: binding.threadId,
      outcome: createdBySync ? "posted_by_sync" : "posted_manual",
      detail: {
        repoAlias,
        stageId,
        stageAttemptId,
        candidateSha,
        approverDiscordUserId,
        paperclipUserId: approverPaperclipUserId,
        discordMessageId: postedId,
        expiresAt,
        createdBySync
      },
      nowIso
    });

    return { approveNonce, requestChangesNonce, messageId: postedId, expiresAt };
  }

  private async handleComponentInteraction(
    interaction: DiscordComponentInteraction,
    _eventKey: string
  ): Promise<InteractionHandleResult> {
    const nowIso = this.ctx.nowIso();
    const parsed = parseApprovalComponentCustomId(interaction.customId);
    if (!parsed) {
      return { ok: false, reason: "unknown_component_id" };
    }

    const { nonce, actionSuffix } = parsed;
    const challenge = this.ctx.store.getApprovalChallenge(nonce);

    if (!challenge) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        { content: "[系统摘要] 验收令牌不存在或已失效，未执行任何变更。", ephemeral: true }
      );
      return { ok: false, reason: "challenge_not_found" };
    }

    if (actionSuffix && actionSuffix !== challenge.action) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        { content: "[系统摘要] 验收按钮动作与令牌绑定不一致，已拦截。", ephemeral: true }
      );
      return {
        ok: false,
        reason: "action_mismatch",
        issueId: challenge.issueId,
        threadId: challenge.threadId
      };
    }

    if (challenge.threadId !== interaction.channelId) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        { content: "[系统摘要] 跨讨论串的验收操作已被拦截。", ephemeral: true }
      );
      return { ok: false, reason: "thread_mismatch" };
    }

    if (challenge.discordUserId !== interaction.userId) {
      await this.ctx.discord.respondToInteraction(
        "paperclip",
        interaction.interactionId,
        interaction.interactionToken,
        {
          content: "[系统摘要] 验收未执行（`user_mismatch`）：当前用户不是此验收卡片绑定的授权验收人，操作已拒绝。",
          ephemeral: true
        }
      );
      this.ctx.store.appendAuditLog({
        action: "approval_rejected",
        actorType: "human",
        actorId: interaction.userId,
        issueId: challenge.issueId,
        threadId: challenge.threadId,
        outcome: "user_mismatch",
        detail: {
          noncePrefix: nonce.slice(0, 8),
          expectedDiscordUserId: challenge.discordUserId
        },
        nowIso
      });
      return {
        ok: false,
        reason: "user_mismatch",
        issueId: challenge.issueId,
        threadId: challenge.threadId
      };
    }

    let handleResult: InteractionHandleResult = {
      ok: false,
      reason: "backend_error",
      issueId: challenge.issueId,
      threadId: challenge.threadId
    };

    // R2-04: Send Discord native Deferred ACK (< 3s) BEFORE any Paperclip I/O
    await this.respondWithDeferredAck(interaction, false, async () => {
      const checkNowIso = this.ctx.nowIso();
      const binding =
        this.ctx.store.getThreadBindingByRootIssueId(challenge.issueId) ??
        this.ctx.store.getThreadBindingByThreadId(challenge.threadId);
      const latestChallenge = this.ctx.store.getApprovalChallenge(nonce) ?? challenge;

      const rejectApproval = (
        reason: string,
        explanation: string,
        extraDetail: Record<string, unknown> = {}
      ): DiscordInteractionResponse => {
        this.ctx.store.appendAuditLog({
          action: "approval_rejected",
          actorType: "human",
          actorId: interaction.userId,
          issueId: latestChallenge.issueId,
          threadId: latestChallenge.threadId,
          outcome: reason,
          detail: {
            noncePrefix: nonce.slice(0, 8),
            expectedSha: latestChallenge.candidateSha,
            currentSha: binding?.candidateHeadSha ?? null,
            reviewedSha: binding?.reviewedHeadSha ?? null,
            ...extraDetail
          },
          nowIso: checkNowIso
        });
        handleResult = {
          ok: false,
          reason,
          issueId: latestChallenge.issueId,
          threadId: latestChallenge.threadId
        };
        return {
          content: `[系统摘要] 验收未执行（\`${reason}\`）：${explanation}`,
          ephemeral: false
        };
      };

      if (
        !binding ||
        binding.threadId !== latestChallenge.threadId ||
        binding.rootIssueId !== latestChallenge.issueId
      ) {
        return rejectApproval(
          "missing_thread_binding",
          "任务讨论串绑定记录缺失或不匹配，信息不完整，拒绝审批且禁止代签。"
        );
      }

      // R4-02: Re-verify live project/company scope & repoAlias BEFORE reading/leaking issue details or mutating!
      const scopeCheck = await this.ctx.verifyLiveIssueScope(binding, {
        allowTerminal: true,
        requireRepoAlias: true
      });
      if (scopeCheck.status === "unavailable") {
        this.auditScopeCheckUnavailable(interaction, binding, "approval_component", scopeCheck.error);
        throw new Error(`scope_check_unavailable: ${scopeCheck.error}`);
      }
      if (scopeCheck.status === "out_of_scope") {
        const isRepoAliasOnly =
          scopeCheck.reason === "missing_repo_alias" || scopeCheck.reason === "repo_alias_mismatch";
        this.auditCommandScopeViolation(interaction, binding, "approval_component", scopeCheck.reason, {
          actualCompanyId: scopeCheck.issue?.companyId ?? null,
          actualProjectId: scopeCheck.issue?.projectId ?? null
        });
        if (!isRepoAliasOnly) {
          this.ctx.store.invalidateChallengesForIssue(
            binding.rootIssueId,
            scopeCheck.reason,
            checkNowIso
          );
          handleResult = {
            ok: false,
            reason: scopeCheck.reason,
            issueId: latestChallenge.issueId,
            threadId: latestChallenge.threadId
          };
          return {
            content: `[系统摘要] 验收未执行（\`${scopeCheck.reason}\`）：目标任务已不在当前受控项目作用域内，操作已拒绝。`,
            ephemeral: false
          };
        }
        return rejectApproval(
          scopeCheck.reason,
          "受控项目仓库绑定校验未通过，信息不完整，拒绝审批。"
        );
      }

      const liveIssue = scopeCheck.issue;
      const repoAlias = scopeCheck.repoAlias;

      // 1. Preserve clear rejection reasons for already invalidated / consumed / expired challenges
      if (latestChallenge.consumedOutcome === "invalidated:candidate_sha_changed") {
        return rejectApproval(
          "sha_mismatch",
          "候选提交 SHA 已变更，旧审批卡已作废，请针对新提交重新审查并验收。"
        );
      }
      if (latestChallenge.consumedOutcome === "invalidated:handoff_retracted") {
        return rejectApproval(
          "handoff_retracted",
          "候选交接评论已撤回或缺失，旧审批卡已作废。"
        );
      }
      if (latestChallenge.consumedOutcome === "invalidated:review_approval_retracted") {
        return rejectApproval(
          "reviewed_sha_mismatch",
          "审查通过证据已撤回，旧审批卡已作废，请等待重新审查通过后再验收。"
        );
      }
      if (latestChallenge.consumedOutcome === "invalidated:expired") {
        return rejectApproval("expired", "该验收卡片已过期，操作未执行。");
      }
      if (latestChallenge.consumedAt !== null) {
        if (latestChallenge.consumedOutcome?.startsWith("invalidated:")) {
          const liveStageRaw = this.ctx.isTerminalIssueStatus(liveIssue.status)
            ? ""
            : (liveIssue.executionState?.currentStageId?.trim() ?? "");
          const liveAttemptRaw = this.ctx.isTerminalIssueStatus(liveIssue.status)
            ? ""
            : (liveIssue.executionState?.currentStageAttemptId?.trim() ?? "");
          const currentShaRaw = binding.candidateHeadSha?.trim() ?? "";
          if (liveStageRaw !== latestChallenge.stageId) {
            return rejectApproval("stage_mismatch", "任务当前执行阶段已变更，旧审批卡已失效。", {
              liveStageId: liveStageRaw
            });
          }
          if (liveAttemptRaw !== latestChallenge.stageAttemptId) {
            return rejectApproval("attempt_mismatch", "任务阶段尝试 ID 已变化，旧审批卡已失效。", {
              liveAttemptId: liveAttemptRaw
            });
          }
          if (currentShaRaw !== latestChallenge.candidateSha) {
            return rejectApproval(
              "sha_mismatch",
              "候选提交 SHA 已变更，旧审批卡已作废，请针对新提交重新审查并验收。"
            );
          }
        }
        return rejectApproval("already_consumed", "该验收按钮已被消费，重复点击无效。");
      }
      if (this.ctx.compareTimestamps(latestChallenge.expiresAt, checkNowIso) <= 0) {
        return rejectApproval("expired", "该验收卡片已过期，操作未执行。");
      }

      // 2. R2-01: Re-verify live candidate SHA, stage, attempt, and approver
      const currentCandidateSha = binding.candidateHeadSha?.trim() ?? "";
      if (!currentCandidateSha || !GIT_SHA_RE.test(currentCandidateSha)) {
        return rejectApproval(
          "missing_candidate_sha",
          "任务缺少受信任的候选提交 SHA，信息不完整，拒绝审批。"
        );
      }
      if (currentCandidateSha !== latestChallenge.candidateSha) {
        return rejectApproval(
          "sha_mismatch",
          `候选提交 SHA 已变更为 \`${currentCandidateSha}\`（卡片绑定 \`${latestChallenge.candidateSha}\`），旧审批卡已作废，请针对新提交重新审查并验收。`
        );
      }

      const stageDetection = this.ctx.detectPendingHumanApprovalStageDetailed(liveIssue);
      if (!stageDetection.active) {
        if (stageDetection.reason === "missing_stage_attempt_id") {
          return rejectApproval(
            "missing_stage_attempt_id",
            "任务当前审批阶段缺少 `currentStageAttemptId`，信息不完整，拒绝审批。"
          );
        }
        return rejectApproval(
          "stage_mismatch",
          `任务当前未处于待人工验收阶段（状态：\`${stageDetection.reason}\`），旧审批卡已失效。`,
          { stageReason: stageDetection.reason }
        );
      }

      const liveStageId = stageDetection.active.stageId;
      const liveAttemptId = stageDetection.active.stageAttemptId;
      if (liveStageId !== latestChallenge.stageId) {
        return rejectApproval(
          "stage_mismatch",
          `任务当前执行阶段为 \`${liveStageId}\`（卡片绑定 \`${latestChallenge.stageId}\`），旧审批卡已失效。`,
          { liveStageId }
        );
      }
      if (liveAttemptId !== latestChallenge.stageAttemptId) {
        return rejectApproval(
          "attempt_mismatch",
          `任务阶段尝试 ID 已变更为 \`${liveAttemptId}\`（卡片绑定 \`${latestChallenge.stageAttemptId}\`），旧审批卡已失效。`,
          { liveAttemptId }
        );
      }

      const liveApprover = this.resolveAuthorizedHumanApprover(
        stageDetection.active.targetPaperclipUserId
      );
      if (!liveApprover) {
        return rejectApproval(
          "unmapped_human_approver",
          `任务当前目标审批人 \`${stageDetection.active.targetPaperclipUserId ?? "未指定"}\` 缺少受控 Discord 白名单映射，信息不完整，拒绝审批且禁止代签。`,
          { targetPaperclipUserId: stageDetection.active.targetPaperclipUserId }
        );
      }
      if (
        liveApprover.discordUserId !== interaction.userId ||
        liveApprover.paperclipUserId !== latestChallenge.paperclipUserId
      ) {
        return rejectApproval(
          "approver_mismatch",
          "任务当前授权审批人已变更或与当前操作人不匹配，拒绝审批且禁止代签。",
          {
            liveApproverDiscordUserId: liveApprover.discordUserId,
            liveApproverPaperclipUserId: liveApprover.paperclipUserId
          }
        );
      }

      // 2b. R4-01: Live formal review approval provenance verification (delegated to shared context helper; zero prose regex!)
      const reviewedSha = binding.reviewedHeadSha?.trim() ?? null;
      const isLegacyManualUnreviewedCard =
        latestChallenge.createdBySync !== true &&
        !binding.handoffCommentId &&
        reviewedSha === null;
      let verifiedDecisionId: string | null | undefined = undefined;

      if (!isLegacyManualUnreviewedCard) {
        const evidence = await this.ctx.verifyLiveReviewApprovalEvidence({
          binding,
          issue: liveIssue,
          requireCandidateSha: latestChallenge.candidateSha,
          requireStageId: liveStageId,
          requireStageAttemptId: liveAttemptId,
          requireDecisionId: latestChallenge.reviewedDecisionId ?? null
        });

        if (evidence.status === "unavailable") {
          return rejectApproval(
            "live_evidence_unavailable",
            "无法完整核验实时交接与审查证据，已拒绝本次验收，请稍后重试。",
            { error: evidence.error ?? evidence.reason }
          );
        }

        if (evidence.status === "retracted_handoff") {
          this.ctx.store.clearReviewedHandoffState(
            binding.threadId,
            "handoff_retracted",
            checkNowIso
          );
          return rejectApproval(
            "handoff_retracted",
            "候选交接评论已撤回或缺失，旧审批卡已作废。",
            { handoffCommentId: binding.handoffCommentId ?? null }
          );
        }

        if (evidence.status === "superseded_handoff") {
          this.applySupersededHandoffUpdate({
            binding,
            issue: liveIssue,
            stageAttemptId: liveAttemptId,
            latestCandidateBaseSha: evidence.latestCandidateBaseSha,
            latestCandidateHeadSha: evidence.latestCandidateHeadSha,
            latestHandoffCommentId: evidence.latestHandoffCommentId,
            latestHandoffCreatedAt: evidence.latestHandoffCreatedAt,
            invalidateStageAttemptId: evidence.invalidateStageAttemptId,
            detectedAtClick: true,
            nowIso: checkNowIso
          });
          return rejectApproval(
            "sha_mismatch",
            `实时核验发现更新的候选提交 \`${evidence.latestCandidateHeadSha ?? "unknown"}\`（卡片绑定 \`${latestChallenge.candidateSha}\`），旧审批卡已作废，请针对新提交重新审查并验收。`,
            {
              liveLatestHeadSha: evidence.latestCandidateHeadSha ?? null,
              liveLatestHandoffCommentId: evidence.latestHandoffCommentId ?? null
            }
          );
        }

        if (evidence.status !== "verified") {
          this.ctx.store.recordReviewedHandoff(
            binding.threadId,
            { reviewedHeadSha: null },
            checkNowIso
          );
          const treatAsRetracted =
            evidence.status === "retracted_approval" ||
            evidence.reason === "preceding_review_stage_not_completed" ||
            evidence.reason === "last_decision_changes_requested" ||
            reviewedSha !== null;
          const invalidatedChallenges = this.ctx.store.invalidateChallengesForIssue(
            liveIssue.id,
            treatAsRetracted ? "review_approval_retracted" : "candidate_sha_unreviewed",
            checkNowIso
          );
          this.ctx.store.appendAuditLog({
            action: treatAsRetracted
              ? "review_approval_retracted_invalidated"
              : "review_approval_unverified_invalidated",
            actorType: "system",
            actorId: "coordinator",
            issueId: liveIssue.id,
            threadId: binding.threadId,
            outcome: "invalidated",
            detail: {
              candidateHeadSha: latestChallenge.candidateSha,
              handoffCommentId: binding.handoffCommentId ?? null,
              stageId: liveStageId,
              stageAttemptId: liveAttemptId,
              ...(evidence.status !== "stage_not_ready"
                ? {
                    invalidatedReviewedStageAttemptId:
                      evidence.invalidateStageAttemptId ?? liveAttemptId
                  }
                : {}),
              invalidatedChallenges,
              evidenceStatus: evidence.status,
              reason: evidence.reason,
              detectedAtClick: true
            },
            nowIso: checkNowIso
          });
          return rejectApproval(
            "reviewed_sha_mismatch",
            `实时核验未确认候选提交 \`${latestChallenge.candidateSha}\` 的正式审查通过证据（\`${evidence.reason}\`），旧审批卡已作废。`,
            { invalidatedChallenges, evidenceReason: evidence.reason }
          );
        }

        verifiedDecisionId = evidence.decisionId;
      }

      // 3. Atomically verify user + issue + live stage + live attempt + live candidate SHA + decision + expiry + single-use nonce!
      const consume = this.ctx.store.consumeApprovalChallengeAtomically({
        nonce,
        discordUserId: interaction.userId,
        issueId: liveIssue.id,
        stageId: liveStageId,
        stageAttemptId: liveAttemptId,
        candidateSha: currentCandidateSha,
        ...(verifiedDecisionId !== undefined ? { reviewedDecisionId: verifiedDecisionId } : {}),
        outcomeLabel: `accepted_for_dispatch:${latestChallenge.action}`,
        nowIso: checkNowIso
      });

      if (!consume.ok) {
        const reasonMessages: Record<string, string> = {
          already_consumed: "该验收按钮已被消费，重复点击无效。",
          expired: "该验收卡片已过期，操作未执行。",
          user_mismatch: "当前用户不是此验收卡片绑定的授权验收人，操作已拒绝。",
          stage_mismatch: "任务当前执行阶段已变更，旧审批卡已失效。",
          attempt_mismatch: "任务阶段尝试 ID 已变化，旧审批卡已失效。",
          sha_mismatch: "候选提交 SHA 已变更，旧审批卡已作废，请针对新提交重新验收。",
          decision_mismatch: "审查决策标识已变更，旧审批卡已作废。",
          issue_mismatch: "任务标识不匹配，操作已拒绝。",
          not_found: "验收记录不存在。"
        };
        return rejectApproval(
          consume.reason,
          reasonMessages[consume.reason] ?? "校验失败",
          { liveStageId, liveAttemptId }
        );
      }

      // Invalidate sibling button (e.g., approve vs request_changes) for this stage once one is consumed!
      this.ctx.store.invalidateChallengesForIssue(
        latestChallenge.issueId,
        `sibling_consumed_${latestChallenge.action}`,
        checkNowIso
      );

      const targetStatus: "done" | "in_progress" =
        latestChallenge.action === "approve" ? "done" : "in_progress";
      const decisionComment =
        latestChallenge.action === "approve"
          ? `Human approval via Discord (repo=${repoAlias}, sha=${latestChallenge.candidateSha}, no push/merge/release/deploy granted).`
          : `Human requested changes via Discord (repo=${repoAlias}, sha=${latestChallenge.candidateSha}).`;

      // Check whether this human configured their OWN verified personal Paperclip token
      const humanMap = this.ctx.config.discord.humanUserMap?.[interaction.userId];
      const personalTokenEnv = humanMap?.personalTokenEnv;
      const personalToken = personalTokenEnv ? this.ctx.env[personalTokenEnv]?.trim() : undefined;
      const boardToken = this.ctx.env[this.ctx.config.paperclip.boardTokenEnv]?.trim();

      if (personalToken && personalToken !== boardToken) {
        const updated = await this.ctx.paperclip.submitHumanExecutionDecision({
          issueId: latestChallenge.issueId,
          status: targetStatus,
          comment: decisionComment,
          expectedExecutionStageId: latestChallenge.stageId,
          expectedExecutionStageAttemptId: latestChallenge.stageAttemptId,
          humanPersonalToken: personalToken
        });

        this.ctx.store.updateThreadBindingState(
          latestChallenge.threadId,
          { status: latestChallenge.action === "approve" ? "completed" : "active" },
          this.ctx.nowIso()
        );

        this.ctx.store.appendAuditLog({
          action: "approval_executed_with_personal_token",
          actorType: "human",
          actorId: interaction.userId,
          issueId: latestChallenge.issueId,
          threadId: latestChallenge.threadId,
          outcome: latestChallenge.action,
          detail: {
            repoAlias,
            paperclipUserId: latestChallenge.paperclipUserId,
            candidateSha: latestChallenge.candidateSha,
            reviewedSha: reviewedSha ?? null,
            reviewedDecisionId: verifiedDecisionId ?? null,
            stageId: latestChallenge.stageId,
            stageAttemptId: latestChallenge.stageAttemptId,
            grantsPushOrDeploy: false
          },
          nowIso: this.ctx.nowIso()
        });

        handleResult = {
          ok: true,
          issueId: latestChallenge.issueId,
          threadId: latestChallenge.threadId
        };
        return {
          content: [
            `[系统摘要] 已使用本人独立凭据提交验收决定：\`${latestChallenge.action}\` -> 任务状态 \`${updated.status}\`。`,
            `- 项目/仓库：\`${binding.projectAlias}\`（\`${repoAlias}\`）`,
            `- 候选提交：\`${latestChallenge.candidateSha}\``,
            `- 权限边界：本验收**未授予**推送、合并、发布或部署权限。`
          ].join("\n"),
          ephemeral: false
        };
      }

      // Safe default degradation: NEVER forge human decision with bot/admin token!
      // Provide BOTH authenticated Paperclip UI URL AND exact API PATCH command (mitigates upstream Web UI deadlock #25976)
      const uiBase = this.getPaperclipUiBaseUrl();
      const issueUrl = this.buildIssueUrl(latestChallenge.issueId);
      const patchBody = JSON.stringify({
        status: targetStatus,
        comment: decisionComment,
        expectedExecutionStageId: latestChallenge.stageId,
        expectedExecutionStageAttemptId: latestChallenge.stageAttemptId
      });

      const guidanceText = [
        `[系统摘要] 已核验本次一次性验收请求（\`${latestChallenge.action}\`，仓库 \`${repoAlias}\`，候选 SHA \`${latestChallenge.candidateSha}\`），**禁止由管理员或 Bot 凭据代签**。`,
        `- 请本人登录 Paperclip 完成最终签核：${issueUrl}`,
        `- 若遇到上游 Web UI 审批死锁（Issue #25976），可使用本人独立会话/Token 执行已核实的接口：`,
        `  \`PATCH ${uiBase}/api/issues/${latestChallenge.issueId}\``,
        `  Payload: \`${patchBody}\``,
        `- 权限边界：任务验收不授予 push / merge / release / deploy 权限。`
      ].join("\n");

      this.ctx.store.appendAuditLog({
        action: "approval_degraded_no_impersonation",
        actorType: "human",
        actorId: interaction.userId,
        issueId: latestChallenge.issueId,
        threadId: latestChallenge.threadId,
        outcome: `degraded_safe_handoff:${latestChallenge.action}`,
        detail: {
          repoAlias,
          paperclipUserId: latestChallenge.paperclipUserId,
          candidateSha: latestChallenge.candidateSha,
          reviewedSha: reviewedSha ?? null,
          reviewedDecisionId: verifiedDecisionId ?? null,
          stageId: latestChallenge.stageId,
          stageAttemptId: latestChallenge.stageAttemptId,
          issueUrl,
          grantsPushOrDeploy: false
        },
        nowIso: this.ctx.nowIso()
      });

      handleResult = {
        ok: true,
        reason: "degraded_to_authenticated_human_handoff",
        issueId: latestChallenge.issueId,
        threadId: latestChallenge.threadId
      };
      return { content: guidanceText, ephemeral: false };
    });

    return handleResult;
  }

  // ---------- Discuss 2-Round Controller & R2-05 Durable Dispatch Recovery (A06 + P1-04 + R2-05) ----------

  async advanceDiscussRoundController(
    threadId: string,
    newAgentComments: DiscussAgentComment[]
  ): Promise<void> {
    const latestBinding = this.ctx.store.getThreadBindingByThreadId(threadId);
    if (!latestBinding || latestBinding.mode !== "discuss" || latestBinding.status !== "active") {
      return;
    }

    const participants = latestBinding.discussParticipants;
    if (participants.length < 2) {
      return;
    }

    const respondedSet = new Set(latestBinding.discussRespondedInRound);
    let lastHash = latestBinding.discussLastEvidenceHash;
    let noNewEvidenceCount = latestBinding.discussNoNewEvidenceCount;
    const newlyRespondedInCurrentRound = new Set<string>();

    for (const c of newAgentComments) {
      if (!participants.includes(c.agentId)) continue;
      const normalized = c.body.replace(/\s+/g, " ").trim();
      if (!normalized) continue;
      // Strictly 1 substantive response per participant per round
      if (respondedSet.has(c.agentId)) continue;

      respondedSet.add(c.agentId);
      newlyRespondedInCurrentRound.add(c.agentId);

      const evidenceHash = createHash("sha256")
        .update(normalized.toLowerCase())
        .digest("hex")
        .slice(0, 16);
      if (lastHash && lastHash === evidenceHash) {
        noNewEvidenceCount += 1;
      } else {
        lastHash = evidenceHash;
      }
    }

    // R2-05: Mark durable dispatch rows as "completed" once their participant has responded in round >= 2
    if (latestBinding.discussRound >= 2 && newlyRespondedInCurrentRound.size > 0) {
      const roundRows = this.ctx.store.listDiscussRoundDispatchesForRound(
        threadId,
        latestBinding.discussRound
      );
      const completedIso = this.ctx.nowIso();
      for (const row of roundRows) {
        if (
          newlyRespondedInCurrentRound.has(row.participantAgentId) &&
          (row.status === "pending" || row.status === "failed" || row.status === "dispatched")
        ) {
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "completed",
            lastError: null,
            nowIso: completedIso
          });
        }
      }
    }

    const allRespondedInRound = participants.every((p) => respondedSet.has(p));
    const maxRounds = this.ctx.config.reliability.maxDiscussRounds;
    const updatedAtMs = Date.parse(latestBinding.updatedAt);
    const roundTimedOut =
      !allRespondedInRound &&
      respondedSet.size > 0 &&
      Number.isFinite(updatedAtMs) &&
      this.ctx.nowMs() - updatedAtMs >= DISCUSS_ROUND_TIMEOUT_MS;

    if (
      noNewEvidenceCount >= 1 ||
      (allRespondedInRound && latestBinding.discussRound >= maxRounds) ||
      roundTimedOut
    ) {
      const stopReason =
        noNewEvidenceCount >= 1
          ? "未出现新增证据"
          : roundTimedOut
            ? "讨论轮次超时未收齐双方回应"
            : `已达到最多 ${maxRounds} 轮交叉讨论上限`;

      this.ctx.store.updateThreadBindingState(
        threadId,
        {
          status: "awaiting_approval",
          discussRespondedInRound: Array.from(respondedSet),
          discussLastEvidenceHash: lastHash,
          discussNoNewEvidenceCount: noNewEvidenceCount
        },
        this.ctx.nowIso()
      );

      this.ctx.enqueueSystemSummaryNotice({
        threadId,
        issueId: latestBinding.rootIssueId,
        sourceIssueId: latestBinding.rootIssueId,
        eventKey: `sys:discuss-stop:r${latestBinding.discussRound}`,
        content: [
          `[系统摘要] **讨论已收敛停止**（原因：${stopReason}，当前轮次：${latestBinding.discussRound}/${maxRounds}）。`,
          `- 请人工审阅双方证据与分歧并做最终决定。`,
          `- 如需进入开发修改，请显式发起 \`/task project:${latestBinding.projectAlias} mode:develop\`（讨论模式禁止写代码）。`
        ].join("\n"),
        nowIso: this.ctx.nowIso()
      });
      return;
    }

    if (allRespondedInRound && latestBinding.discussRound < maxRounds) {
      const nextRound = latestBinding.discussRound + 1;
      // R2-05: Atomically advance discuss_round, reset responded list, AND enqueue per-participant pending rows in ONE transaction!
      const { advanced } = this.ctx.store.advanceDiscussRoundAndEnqueueDispatches({
        threadId,
        rootIssueId: latestBinding.rootIssueId,
        fromRound: latestBinding.discussRound,
        toRound: nextRound,
        participants,
        discussLastEvidenceHash: lastHash,
        discussNoNewEvidenceCount: noNewEvidenceCount,
        nowIso: this.ctx.nowIso()
      });

      if (advanced) {
        await this.drainPendingDiscussDispatches(threadId);
      }
      return;
    }

    this.ctx.store.updateThreadBindingState(
      threadId,
      {
        discussRespondedInRound: Array.from(respondedSet),
        discussLastEvidenceHash: lastHash,
        discussNoNewEvidenceCount: noNewEvidenceCount
      },
      this.ctx.nowIso()
    );
  }

  /**
   * R2-05: Drains durable pending/failed discuss-round dispatches per participant idempotently.
   * Already "dispatched" or "completed" participants are never woken again; prior failed attempts
   * reconcile live run/comment state before retrying; per-participant errors are isolated and visible.
   */
  async drainPendingDiscussDispatches(threadId?: string): Promise<DiscussDispatchDrainSummary> {
    const summary: DiscussDispatchDrainSummary = {
      attempted: 0,
      dispatched: 0,
      skipped: 0,
      failed: 0
    };

    const pendingRows = this.ctx.store.listPendingDiscussRoundDispatches(threadId);
    if (pendingRows.length === 0) {
      return summary;
    }

    const noticesByThreadRound = new Map<string, { threadId: string; roundNumber: number; lines: string[] }>();
    const addNotice = (targetThreadId: string, roundNumber: number, line: string): void => {
      const key = `${targetThreadId}:r${roundNumber}`;
      const existing = noticesByThreadRound.get(key);
      if (existing) {
        existing.lines.push(line);
      } else {
        noticesByThreadRound.set(key, { threadId: targetThreadId, roundNumber, lines: [line] });
      }
    };

    for (const row of pendingRows) {
      if (this.inFlightDiscussDispatchIds.has(row.id)) {
        continue;
      }
      this.inFlightDiscussDispatchIds.add(row.id);

      try {
        const nowIso = this.ctx.nowIso();
        const binding = this.ctx.store.getThreadBindingByThreadId(row.threadId);
        if (!binding || binding.mode !== "discuss") {
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "skipped",
            lastError: "thread_binding_missing_or_not_discuss",
            nowIso
          });
          summary.skipped += 1;
          continue;
        }

        if (binding.status === "paused") {
          // R2-05: Defer while thread is paused without permanently skipping; resumes after /resume
          summary.skipped += 1;
          continue;
        }

        if (binding.status !== "active") {
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "skipped",
            lastError: `thread_not_active:${binding.status}`,
            nowIso
          });
          this.ctx.store.appendAuditLog({
            action: "discuss_round_dispatch_skipped",
            actorType: "system",
            actorId: "coordinator",
            issueId: row.rootIssueId,
            threadId: row.threadId,
            outcome: `thread_not_active:${binding.status}`,
            detail: {
              dispatchId: row.id,
              roundNumber: row.roundNumber,
              participantAgentId: row.participantAgentId
            },
            nowIso
          });
          summary.skipped += 1;
          continue;
        }

        if (binding.discussRound > row.roundNumber) {
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "skipped",
            lastError: "round_already_superseded",
            nowIso
          });
          summary.skipped += 1;
          continue;
        }

        const project = this.ctx.config.projects[binding.projectAlias];
        const bot = findBotByAgentId(this.ctx.config, row.participantAgentId);
        const displayName = bot?.displayName ?? row.participantAgentId;

        if (
          !project ||
          !project.allowedAgentIds.includes(row.participantAgentId) ||
          !bot ||
          !isBotEnabled(bot, bot.role) ||
          bot.role === "muse"
        ) {
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "skipped",
            lastError: "participant_not_allowed_or_disabled",
            nowIso
          });
          this.ctx.store.appendAuditLog({
            action: "discuss_round_dispatch_skipped",
            actorType: "system",
            actorId: "coordinator",
            issueId: row.rootIssueId,
            threadId: row.threadId,
            outcome: "participant_not_allowed_or_disabled",
            detail: {
              dispatchId: row.id,
              roundNumber: row.roundNumber,
              participantAgentId: row.participantAgentId
            },
            nowIso
          });
          summary.skipped += 1;
          continue;
        }

        const scope = await this.ctx.verifyLiveIssueScope(binding, { allowTerminal: false });
        if (scope.status === "unavailable") {
          const correlationId = this.makeCorrelationId();
          const safeErr = formatSafeInternalError(scope.error);
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "failed",
            lastError: safeErr,
            incrementAttempts: true,
            nowIso: this.ctx.nowIso()
          });
          this.ctx.store.appendAuditLog({
            action: "discuss_round_dispatch_failed",
            actorType: "system",
            actorId: "coordinator",
            issueId: row.rootIssueId,
            threadId: row.threadId,
            outcome: "get_issue_failed",
            detail: {
              correlationId,
              dispatchId: row.id,
              roundNumber: row.roundNumber,
              participantAgentId: row.participantAgentId,
              attempts: row.attempts + 1,
              error: safeErr
            },
            nowIso: this.ctx.nowIso()
          });
          addNotice(
            row.threadId,
            row.roundNumber,
            `${displayName}：第 ${row.roundNumber} 轮分派读取任务状态失败（关联编号：${correlationId}），已保留待恢复重试。`
          );
          summary.attempted += 1;
          summary.failed += 1;
          continue;
        }
        if (scope.status === "out_of_scope") {
          const isTerminal = scope.reason === "target_issue_terminal";
          const skipReason = isTerminal
            ? `root_issue_terminal:${scope.issue?.status ?? "terminal"}`
            : `scope_mismatch:${scope.reason}`;
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "skipped",
            lastError: skipReason,
            nowIso: this.ctx.nowIso()
          });
          this.ctx.store.appendAuditLog({
            action: isTerminal ? "discuss_round_dispatch_skipped" : "inbound_scope_violation",
            actorType: "system",
            actorId: "coordinator",
            issueId: row.rootIssueId,
            threadId: row.threadId,
            outcome: isTerminal ? skipReason : scope.reason,
            detail: {
              phase: "discuss_round_dispatch",
              dispatchId: row.id,
              roundNumber: row.roundNumber,
              participantAgentId: row.participantAgentId,
              expectedCompanyId: binding.companyId,
              expectedProjectId: binding.projectId,
              actualCompanyId: scope.issue?.companyId ?? null,
              actualProjectId: scope.issue?.projectId ?? null
            },
            nowIso: this.ctx.nowIso()
          });
          summary.skipped += 1;
          continue;
        }
        const rootIssue = scope.issue;

        if (rootIssue.status === "paused") {
          // R2-05: Defer while root issue is paused externally in Paperclip without losing pending/failed row
          summary.skipped += 1;
          continue;
        }

        // Already responded in current round -> mark completed without waking again
        if (
          binding.discussRound === row.roundNumber &&
          binding.discussRespondedInRound.includes(row.participantAgentId)
        ) {
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "completed",
            targetIssueId: row.targetIssueId ?? row.rootIssueId,
            lastError: null,
            nowIso: this.ctx.nowIso()
          });
          summary.dispatched += 1;
          continue;
        }

        // Reconcile prior failed attempt before retrying (prevents double-wake after ambiguous timeout)
        if (row.attempts > 0) {
          const reconciled = await this.reconcilePriorDiscussDispatchAttempt(row, binding, project);
          if (reconciled) {
            if (reconciled.status === "uncertain_keep_pending") {
              const correlationId = this.makeCorrelationId();
              this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
                status: "failed",
                lastError: `reconcile_uncertain:${reconciled.error}`,
                incrementAttempts: true,
                nowIso: this.ctx.nowIso()
              });
              this.ctx.store.appendAuditLog({
                action: "discuss_round_dispatch_reconcile_uncertain",
                actorType: "system",
                actorId: "coordinator",
                issueId: row.rootIssueId,
                threadId: row.threadId,
                outcome: "uncertain_keep_pending",
                detail: {
                  correlationId,
                  dispatchId: row.id,
                  roundNumber: row.roundNumber,
                  participantAgentId: row.participantAgentId,
                  error: reconciled.error
                },
                nowIso: this.ctx.nowIso()
              });
              addNotice(
                row.threadId,
                row.roundNumber,
                `${displayName}：第 ${row.roundNumber} 轮上次唤醒结果不明且核对未完成（关联编号：${correlationId}），已暂缓重发并保留待恢复。`
              );
              summary.attempted += 1;
              summary.failed += 1;
              continue;
            }
            if (
              reconciled.status === "completed" &&
              binding.discussRound === row.roundNumber &&
              !binding.discussRespondedInRound.includes(row.participantAgentId)
            ) {
              const latestThread =
                this.ctx.store.getThreadBindingByThreadId(row.threadId) ?? binding;
              if (
                latestThread.discussRound === row.roundNumber &&
                !latestThread.discussRespondedInRound.includes(row.participantAgentId)
              ) {
                this.ctx.store.updateThreadBindingState(
                  row.threadId,
                  {
                    discussRespondedInRound: [
                      ...latestThread.discussRespondedInRound,
                      row.participantAgentId
                    ]
                  },
                  this.ctx.nowIso()
                );
              }
            }
            this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
              status: reconciled.status,
              targetIssueId: reconciled.targetIssueId,
              wakeupRunId: reconciled.wakeupRunId,
              lastError: null,
              nowIso: this.ctx.nowIso()
            });
            summary.dispatched += 1;
            continue;
          }
        }

        // A shared reply can appear before the worker has finalized its child.
        // Wait for that assignment to finish before scheduling the next round.
        if (this.ctx.config.projects[binding.projectAlias]?.separateDiscussionTasks && row.attempts === 0) {
          const prior = await this.ctx.resolveVerifiedDelegatedChildTask({
            rootIssueId: row.rootIssueId, participantAgentId: row.participantAgentId,
            companyId: binding.companyId, projectId: binding.projectId, threadId: binding.threadId
          });
          if (prior.status === "verified" || prior.status === "lookup_unavailable") continue;
        }

        summary.attempted += 1;
        try {
          const res = await this.ctx.dispatchParticipantWakeup({
            rootIssueId: row.rootIssueId,
            agentId: row.participantAgentId,
            reason: `discord_discuss_round_${row.roundNumber}`,
            mode: "discuss",
            isMultiParticipant: true,
            assignTarget: false,
            checkExistingChild: true,
            idempotencyKey: `discuss-r${row.roundNumber}:${row.rootIssueId}:${row.participantAgentId}`,
            companyId: binding.companyId,
            projectId: binding.projectId,
            projectAlias: binding.projectAlias,
            threadId: binding.threadId
          });

          if (res.receipt.skipped) {
            const skipReason = res.receipt.skipReason ?? "wakeup_skipped";
            this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
              status: "skipped",
              targetIssueId: res.targetIssueId,
              wakeupRunId: res.receipt.runId,
              lastError: skipReason,
              incrementAttempts: true,
              nowIso: this.ctx.nowIso()
            });
            if (res.notice) {
              addNotice(row.threadId, row.roundNumber, res.notice);
            } else {
              addNotice(
                row.threadId,
                row.roundNumber,
                `${displayName} 唤醒被 Paperclip 跳过（原因：\`${skipReason}\`，未确认运行）。`
              );
            }
            summary.skipped += 1;
          } else if (res.receipt.accepted || res.receipt.woken || Boolean(res.delegatedChildIssueId)) {
            this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
              status: "dispatched",
              targetIssueId: res.targetIssueId,
              wakeupRunId: res.receipt.runId,
              lastError: null,
              incrementAttempts: true,
              nowIso: this.ctx.nowIso()
            });
            summary.dispatched += 1;
          } else {
            this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
              status: "failed",
              targetIssueId: res.targetIssueId,
              wakeupRunId: res.receipt.runId,
              lastError: "wakeup_not_accepted",
              incrementAttempts: true,
              nowIso: this.ctx.nowIso()
            });
            addNotice(
              row.threadId,
              row.roundNumber,
              `${displayName}：第 ${row.roundNumber} 轮唤醒未收到 Paperclip 受理回执，已保留待恢复重试。`
            );
            summary.failed += 1;
          }
        } catch (err) {
          const correlationId = this.makeCorrelationId();
          const safeErr = formatSafeInternalError(err);
          this.ctx.store.updateDiscussRoundDispatchResult(row.id, {
            status: "failed",
            lastError: safeErr,
            incrementAttempts: true,
            nowIso: this.ctx.nowIso()
          });
          this.ctx.store.appendAuditLog({
            action: "discuss_round_dispatch_failed",
            actorType: "system",
            actorId: "coordinator",
            issueId: row.rootIssueId,
            threadId: row.threadId,
            outcome: "dispatch_error",
            detail: {
              correlationId,
              dispatchId: row.id,
              roundNumber: row.roundNumber,
              participantAgentId: row.participantAgentId,
              attempts: row.attempts + 1,
              error: safeErr
            },
            nowIso: this.ctx.nowIso()
          });
          addNotice(
            row.threadId,
            row.roundNumber,
            `${displayName}：第 ${row.roundNumber} 轮唤醒失败（关联编号：${correlationId}），已持久化待恢复重试，不影响其他参与者。`
          );
          summary.failed += 1;
        }
      } finally {
        this.inFlightDiscussDispatchIds.delete(row.id);
      }
    }

    for (const noticeGroup of noticesByThreadRound.values()) {
      if (noticeGroup.lines.length === 0) continue;
      await this.ctx.sendSafePaperclipAlert(
        noticeGroup.threadId,
        [
          `[系统摘要] 第 ${noticeGroup.roundNumber} 轮交叉讨论派发提醒：`,
          ...noticeGroup.lines.map((line) => `- ${line}`)
        ].join("\n")
      );
    }

    return summary;
  }

  private async reconcilePriorDiscussDispatchAttempt(
    row: DiscussRoundDispatchRecord,
    binding: ThreadBinding,
    project: ProjectConfig
  ): Promise<
    | { status: "dispatched" | "completed"; targetIssueId: string | null; wakeupRunId: string | null }
    | { status: "uncertain_keep_pending"; error: string }
    | null
  > {
    const nowIso = this.ctx.nowIso();
    let runProbeError: string | null = null;

    // 1. If a prior attempt already captured a wakeupRunId, inspect live run status first
    if (row.wakeupRunId && typeof this.ctx.paperclip.getHeartbeatRun === "function") {
      try {
        const run = await this.ctx.paperclip.getHeartbeatRun(row.wakeupRunId);
        if (
          run &&
          (run.status === "queued" ||
            run.status === "running" ||
            run.status === "succeeded" ||
            run.status === "scheduled_retry")
        ) {
          this.ctx.store.appendAuditLog({
            action: "discuss_round_dispatch_reconciled",
            actorType: "system",
            actorId: "coordinator",
            issueId: run.issueId ?? row.targetIssueId ?? row.rootIssueId,
            threadId: row.threadId,
            outcome: `run_${run.status}`,
            detail: {
              dispatchId: row.id,
              roundNumber: row.roundNumber,
              participantAgentId: row.participantAgentId,
              wakeupRunId: run.id
            },
            nowIso
          });
          return {
            status: "dispatched",
            targetIssueId: run.issueId ?? row.targetIssueId ?? row.rootIssueId,
            wakeupRunId: run.id
          };
        }
      } catch (err) {
        if (isUncertainDispatchError(row.lastError)) {
          runProbeError = formatSafeInternalError(err);
        }
      }
    }

    // 2. R3-07 & R3-08: Paginate ALL post-cursor comments via shared `listAllCommentsAscending`
    // and accept ONLY genuinely shareable replies (`isCommentShareable`)!
    const candidateIssueIds = new Set<string>([row.rootIssueId]);
    if (row.targetIssueId) {
      candidateIssueIds.add(row.targetIssueId);
    }
    const activeDelegation = this.ctx.store.getActiveDelegatedChildTask(
      row.rootIssueId,
      row.participantAgentId
    );
    if (
      activeDelegation &&
      activeDelegation.companyId === binding.companyId &&
      activeDelegation.projectId === binding.projectId
    ) {
      candidateIssueIds.add(activeDelegation.childIssueId);
    }

    const seenOutboxKeys = new Set(
      this.ctx.store
        .listOutboxForThread(row.threadId)
        .map((item) => `${item.issueId}:${item.commentId}`)
    );

    let evidenceIncompleteError: string | null = runProbeError;

    for (const issueId of candidateIssueIds) {
      const cursor = this.ctx.store.getIssueCursor(issueId);
      try {
        const { comments: newerComments, truncated } = await this.ctx.listAllCommentsAscending(
          issueId,
          { afterCommentId: cursor?.lastCommentId ?? undefined }
        );
        const alreadyResponded = newerComments.some(
          (c) =>
            this.ctx.isCommentShareable(c, project) &&
            c.authorAgentId === row.participantAgentId &&
            (!c.authorType || c.authorType === "agent") &&
            !seenOutboxKeys.has(`${issueId}:${c.id}`)
        );
        if (alreadyResponded) {
          this.ctx.store.appendAuditLog({
            action: "discuss_round_dispatch_reconciled",
            actorType: "system",
            actorId: "coordinator",
            issueId,
            threadId: row.threadId,
            outcome: "completed_already_responded",
            detail: {
              dispatchId: row.id,
              roundNumber: row.roundNumber,
              participantAgentId: row.participantAgentId
            },
            nowIso
          });
          return {
            status: "completed",
            targetIssueId: issueId,
            wakeupRunId: row.wakeupRunId
          };
        }
        if (truncated) {
          evidenceIncompleteError = evidenceIncompleteError ?? "comment_history_truncated";
        }
      } catch (err) {
        evidenceIncompleteError = evidenceIncompleteError ?? formatSafeInternalError(err);
      }
    }

    if (evidenceIncompleteError !== null) {
      return {
        status: "uncertain_keep_pending",
        error: evidenceIncompleteError
      };
    }

    return null;
  }

  // ---------- Bot Disconnect / Reconnect Isolation & Alerts (A11 + P1-06) ----------

  async handleBotDisconnect(role: BotRole, reason: string): Promise<void> {
    const currentStatus = this.ctx.discord.getBotStatus(role);
    // Preserve "attention" (e.g., 401/4004 auth/config fault) instead of clobbering to "disconnected"
    const nextState = currentStatus.state === "attention" ? "attention" : "disconnected";
    this.ctx.discord.setBotConnectionState(role, nextState, reason);

    this.ctx.store.appendAuditLog({
      action: "bot_disconnected",
      actorType: "bot",
      actorId: role,
      outcome: nextState,
      detail: { reason, state: nextState },
      nowIso: this.ctx.nowIso()
    });

    if (role === "paperclip") return;
    const attention = nextState === "attention";
    if (this.outages.get(role)?.attention !== attention) {
      this.outages.set(role, { since: this.ctx.nowMs(), attention, notified: false });
    }
    if (attention) await this.flushDisconnectAlerts();
  }

  // The existing gateway poll owns delivery. No extra timers or per-thread fan-out.
  private readonly outages = new Map<BotRole, { since: number; attention: boolean; notified: boolean }>();
  private readonly sending = new Set<string>();
  private readonly retryAt = new Map<string, number>();

  async flushDisconnectAlerts(): Promise<void> {
    const { discord, store, config } = this.ctx;
    if (discord.getBotStatus("paperclip").state !== "online") return;
    const now = this.ctx.nowMs();
    const groups = new Map<string, BotRole[]>();
    for (const [role, outage] of this.outages) {
      if (outage.notified || discord.getBotStatus(role).state === "online") continue;
      if (!outage.attention && now - outage.since < 60_000) continue;
      const key = outage.attention ? "attention:" + role : "gateway";
      groups.set(key, [...(groups.get(key) ?? []), role]);
    }
    for (const [key, roles] of groups) {
      if (this.sending.has(key) || now < (this.retryAt.get(key) ?? 0) ||
          now - store.lastDisconnectNotice(key) < 30 * 60_000) continue;
      const active = roles.filter(role => {
        const outage = this.outages.get(role);
        return outage && !outage.notified && discord.getBotStatus(role).state !== "online" &&
          (outage.attention ? key === "attention:" + role : key === "gateway" && now - outage.since >= 60_000);
      });
      if (!active.length) continue;
      const pending = active.map(role => this.outages.get(role)!);
      const status = key === "gateway" ? "持续至少 60 秒，正在自动重连" : "状态：attention，需人工核查凭据或配置";
      const content = "[系统摘要] 告警：" + active.map(r => "Bot `" + r + "` 已断线").join("、") +
        "（" + status + "）。待发评论已保留，恢复后由原身份补发，禁止其他 Bot 冒名代发。";
      this.sending.add(key);
      try {
        let outcome = "sent";
        try {
          await discord.postMessage("paperclip", config.discord.parentChannelId, { content });
        } catch (error) {
          if (!(error instanceof DiscordApiError && error.kind === "ambiguous")) {
            this.retryAt.set(key, this.ctx.nowMs() + 60_000);
            continue;
          }
          // A lost receipt can still mean Discord delivered the alert.
          outcome = "delivery_unknown";
        }
        for (const outage of pending) outage.notified = true;
        this.retryAt.delete(key);
        store.appendAuditLog({ action: "disconnect_notice", actorType: "system", actorId: key,
          outcome, detail: { roles: active }, nowIso: this.ctx.nowIso() });
      } finally {
        this.sending.delete(key);
      }
    }
  }

  async handleBotReconnect(role: BotRole): Promise<BotReconnectSummary> {
    this.outages.delete(role);
    this.ctx.discord.setBotConnectionState(role, "online");
    if (role === "paperclip") await this.flushDisconnectAlerts();
    this.ctx.store.appendAuditLog({
      action: "bot_reconnected",
      actorType: "bot",
      actorId: role,
      outcome: "online",
      detail: {},
      nowIso: this.ctx.nowIso()
    });

    const backfilledMessages =
      role === "paperclip" && this.ctx.hooks.backfillInboundThreads
        ? await this.ctx.hooks.backfillInboundThreads()
        : 0;

    const reconcile = this.ctx.hooks.reconcileDeliveryUnknown
      ? await this.ctx.hooks.reconcileDeliveryUnknown({ onlyBotRole: role })
      : {
          reconciledSent: 0,
          rescheduledRetry: 0,
          stillUnknownAlerted: 0,
          deadLettered: 0
        };

    const drain = this.ctx.hooks.drainOutbox
      ? await this.ctx.hooks.drainOutbox(undefined, { onlyBotRole: role })
      : {
          sent: 0,
          retried: 0,
          deliveryUnknown: 0,
          deadLettered: 0,
          skippedBotOffline: 0,
          skippedOrderedBackpressure: 0
        };

    return { backfilledMessages, reconcile, drain };
  }
}
