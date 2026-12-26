import { PaperclipHttpClient } from "./paperclip-client.js";
import { randomUUID } from "node:crypto";
import { findBotByUserId, getConfiguredBots, isBotEnabled } from "./config.js";
import {
  type CoordinatorContext,
  DelegatedChildLookupUnavailableError,
  type InboundHandleResult,
  type InboundRouterContract,
  type LiveIssueScopeCheckResult,
  type ParticipantDispatchResult,
  SCOPE_MISMATCH_REASONS
} from "./coordinator-context.js";
import { redactText } from "./redaction.js";
import {
  compareDiscordSnowflakes,
  type InboundEventLeaseRecord,
  makeInboundEventKey
} from "./store.js";
import type {
  BotConfig,
  BotRole,
  DiscordInboundMessageEvent,
  DiscordMessage,
  DiscordUser,
  InboundDeliveryRecord,
  ThreadBinding
} from "./types.js";

const INBOUND_BACKFILL_PAGE_SIZE = 100;
const INBOUND_BACKFILL_MAX_PAGES = 100;
const DEFAULT_INBOUND_LEASE_TTL_MS = 30_000;

interface ParsedBotMentions {
  paperclipMentioned: boolean;
  agentBots: BotConfig[];
  cleanedText: string;
}

export class InboundRouter implements InboundRouterContract {
  private readonly ctx: CoordinatorContext;
  private readonly inFlightEvents = new Map<string, Promise<InboundHandleResult>>();

  constructor(ctx: CoordinatorContext) {
    this.ctx = ctx;
  }

  // ---------- Inbound Message Admission (A03, A04, A09, P1-01, P1-04) ----------

  async handleInboundMessage(event: DiscordInboundMessageEvent): Promise<InboundHandleResult> {
    const msg = event.message;
    const nowIso = this.ctx.nowIso();

    // 1. A03: Strictly drop bots, webhooks, system messages, and self/sibling echoes
    if (
      msg.author.bot === true ||
      msg.author.system === true ||
      Boolean(msg.webhookId) ||
      Boolean(findBotByUserId(this.ctx.config, msg.author.id))
    ) {
      return {
        action: "ignored",
        outcome: "ignored",
        reason: "non_human_or_bot_echo"
      };
    }

    // 2. A04: Strict guild, channel/thread, and human allowlist enforcement
    if (msg.guildId !== this.ctx.config.discord.guildId) {
      this.ctx.store.appendAuditLog({
        action: "inbound_rejected",
        actorType: "human",
        actorId: msg.author.id,
        outcome: "rejected_guild",
        detail: { guildId: msg.guildId ?? null, channelId: msg.channelId },
        nowIso
      });
      return {
        action: "ignored",
        outcome: "ignored",
        reason: "unauthorized_guild"
      };
    }

    const isParentChannel = msg.channelId === this.ctx.config.discord.parentChannelId;
    const threadBinding = isParentChannel
      ? null
      : this.ctx.store.getThreadBindingByThreadId(msg.channelId);

    if (!isParentChannel && !threadBinding) {
      this.ctx.store.appendAuditLog({
        action: "inbound_rejected",
        actorType: "human",
        actorId: msg.author.id,
        outcome: "rejected_channel",
        detail: { channelId: msg.channelId },
        nowIso
      });
      return {
        action: "ignored",
        outcome: "ignored",
        reason: "unauthorized_channel"
      };
    }

    if (!this.ctx.config.discord.allowedHumanDiscordUserIds.includes(msg.author.id)) {
      this.ctx.store.appendAuditLog({
        action: "inbound_rejected",
        actorType: "human",
        actorId: msg.author.id,
        threadId: threadBinding?.threadId ?? null,
        issueId: threadBinding?.rootIssueId ?? null,
        outcome: "rejected_guest",
        detail: { channelId: msg.channelId },
        nowIso
      });
      return {
        action: "ignored",
        outcome: "ignored",
        reason: "unauthorized_human"
      };
    }

    const eventKey = makeInboundEventKey(msg.guildId, msg.channelId, msg.id);

    // 3. P1-01 / A09: Content-missing events MUST return immediately WITHOUT entering
    //    single-flight or touching SQLite!
    const hasContent = msg.content.trim().length > 0;
    const hasFullContent = event.receiverHasMessageContentIntent || hasContent;
    if (!hasFullContent) {
      return {
        action: "deferred_content_missing",
        outcome: "deferred_empty_content",
        reason: "receiver_missing_message_content_intent",
        eventKey
      };
    }

    // 4. P1-01: In-process single-flight keyed strictly by (guildId, channelId, messageId)
    //    (NEVER by receivedByBot!). Concurrent duplicates coalesce and resolve cleanly with 0 rejections.
    const existingFlight = this.inFlightEvents.get(eventKey);
    if (existingFlight) {
      try {
        const leaderResult = await existingFlight;
        return {
          action: "replayed_resumed",
          outcome: "duplicate_ignored",
          reason: "concurrent_duplicate_ignored",
          eventKey,
          issueId: leaderResult.issueId,
          threadId: leaderResult.threadId,
          wokenAgentIds: []
        };
      } catch {
        // Coalesced duplicate never throws when leader fails; leader reports the failure
        return {
          action: "replayed_resumed",
          outcome: "duplicate_ignored",
          reason: "concurrent_leader_failed",
          eventKey,
          wokenAgentIds: []
        };
      }
    }

    const targetKind = isParentChannel ? "root_mention" : "thread_reply";
    const flightPromise = this.executeWithDurableLease({
      event,
      eventKey,
      isParentChannel,
      threadBinding,
      targetKind
    });

    this.inFlightEvents.set(eventKey, flightPromise);
    try {
      return await flightPromise;
    } finally {
      if (this.inFlightEvents.get(eventKey) === flightPromise) {
        this.inFlightEvents.delete(eventKey);
      }
    }
  }

  private async executeWithDurableLease(params: {
    event: DiscordInboundMessageEvent;
    eventKey: string;
    isParentChannel: boolean;
    threadBinding: ThreadBinding | null;
    targetKind: string;
  }): Promise<InboundHandleResult> {
    const { event, eventKey, isParentChannel, threadBinding, targetKind } = params;
    const msg = event.message;
    const leaseOwner = `${event.receivedByBot}:${randomUUID()}`;
    const nowIso = this.ctx.nowIso();

    const lease = this.ctx.store.acquireInboundEventLease({
      guildId: msg.guildId!,
      channelId: msg.channelId,
      messageId: msg.id,
      authorId: msg.author.id,
      content: msg.content,
      hasFullContent: true,
      receivedByBot: event.receivedByBot,
      leaseOwner,
      targetKind,
      threadId: isParentChannel ? null : (threadBinding?.threadId ?? msg.channelId),
      rootIssueId: isParentChannel ? null : (threadBinding?.rootIssueId ?? null),
      rawMentionsJson: JSON.stringify(msg.mentions ?? []),
      replyAuthorId: msg.referencedMessage?.author?.id ?? null,
      nowIso,
      leaseTtlMs: DEFAULT_INBOUND_LEASE_TTL_MS
    });

    if (lease.outcome === "deferred_empty_content") {
      return {
        action: "deferred_content_missing",
        outcome: "deferred_empty_content",
        reason: "receiver_missing_message_content_intent",
        eventKey
      };
    }

    if (lease.outcome === "already_completed") {
      return {
        action: "replayed_resumed",
        outcome: "duplicate_ignored",
        reason: "already_completed",
        eventKey,
        issueId: lease.event.createdIssueId ?? lease.event.rootIssueId ?? undefined,
        threadId: lease.event.createdThreadId ?? lease.event.threadId ?? undefined,
        wokenAgentIds: []
      };
    }

    if (lease.outcome === "locked_by_other") {
      return {
        action: "replayed_resumed",
        outcome: "duplicate_ignored",
        reason: "locked_by_other",
        eventKey,
        issueId: lease.event.createdIssueId ?? lease.event.rootIssueId ?? undefined,
        threadId: lease.event.createdThreadId ?? lease.event.threadId ?? undefined,
        wokenAgentIds: []
      };
    }

    const parsedMentions = this.extractExplicitBotMentions(msg);

    try {
      if (isParentChannel) {
        return await this.handleParentChannelMessage({
          eventKey,
          leaseOwner,
          isRecovery: lease.isRecovery,
          msg,
          mentions: parsedMentions
        });
      }

      const latestBinding =
        this.ctx.store.getThreadBindingByThreadId(msg.channelId) ?? threadBinding!;
      return await this.handleThreadMessage({
        eventKey,
        leaseOwner,
        isRecovery: lease.isRecovery,
        msg,
        binding: latestBinding,
        mentions: parsedMentions
      });
    } catch (err) {
      const safeError = redactText(err instanceof Error ? err.message : String(err)).text;
      this.ctx.store.releaseInboundEventLease(
        eventKey,
        leaseOwner,
        "failed",
        this.ctx.nowIso(),
        safeError
      );
      throw err;
    }
  }

  private formatWakeupDeliveryResultRef(dispatchRes: ParticipantDispatchResult): string {
    if (!dispatchRes.receipt.woken && !dispatchRes.receipt.skipped) {
      return `unconfirmed:${dispatchRes.targetIssueId}`;
    }
    return dispatchRes.receipt.woken
      ? dispatchRes.delegatedChildIssueId
        ? `delegated:${dispatchRes.delegatedChildIssueId}:woken:${dispatchRes.receipt.runId ?? "accepted"}`
        : `woken:${dispatchRes.receipt.runId ?? "accepted"}`
      : `skipped:${dispatchRes.receipt.skipReason ?? "wakeup_skipped"}`;
  }

  private auditInboundScopeCheck(params: {
    binding: ThreadBinding;
    scope: Exclude<LiveIssueScopeCheckResult, { status: "authorized" }>;
    phase: "live_inbound" | "recovery_replay" | "backfill" | "recovery";
    actorType: "human" | "system";
    actorId: string;
    eventKey?: string;
    messageId?: string;
    nowIso?: string;
  }): string | null {
    const ts = params.nowIso ?? this.ctx.nowIso();
    if (params.scope.status === "out_of_scope") {
      this.ctx.store.appendAuditLog({
        action: "inbound_scope_violation",
        actorType: params.actorType,
        actorId: params.actorId,
        issueId: params.binding.rootIssueId,
        threadId: params.binding.threadId,
        outcome: params.scope.reason,
        detail: {
          ...(params.eventKey ? { eventKey: params.eventKey } : {}),
          ...(params.messageId ? { messageId: params.messageId } : {}),
          projectAlias: params.binding.projectAlias,
          expectedCompanyId: params.binding.companyId,
          expectedProjectId: params.binding.projectId,
          actualCompanyId: params.scope.issue?.companyId ?? null,
          actualProjectId: params.scope.issue?.projectId ?? null,
          actualStatus: params.scope.issue?.status ?? null,
          reason: params.scope.reason,
          phase: params.phase
        },
        nowIso: ts
      });
      return null;
    }

    const safeScopeError = redactText(params.scope.error).text;
    this.ctx.store.appendAuditLog({
      action: "inbound_scope_check_unavailable",
      actorType: "system",
      actorId: "coordinator",
      issueId: params.binding.rootIssueId,
      threadId: params.binding.threadId,
      outcome: "scope_check_unavailable",
      detail: {
        ...(params.eventKey ? { eventKey: params.eventKey } : {}),
        ...(params.messageId ? { messageId: params.messageId } : {}),
        error: safeScopeError,
        phase: params.phase
      },
      nowIso: ts
    });
    return safeScopeError;
  }

  private async filterEligibleMentionedBots(params: {
    bots: readonly BotConfig[];
    allowedAgentIds?: readonly string[];
    projectAlias?: string;
    maxParticipants?: number;
    museCheck?: { companyId: string; brief: string; actorId: string; approvedResearchBrief: boolean };
    context: "root" | "thread";
  }): Promise<{ eligible: Array<{ bot: BotConfig; agentId: string }>; warnings: string[] }> {
    const eligible: Array<{ bot: BotConfig; agentId: string }> = [];
    const warnings: string[] = [];
    const noSwapSuffix =
      params.context === "root" ? "（不会自动替换为其他 Agent）。" : "（不会自动换人）。";

    for (const bot of params.bots) {
      if (!isBotEnabled(bot, bot.role) || !bot.paperclipAgentId) {
        warnings.push(`${bot.displayName ?? bot.role} 未启用或未接入，已跳过${noSwapSuffix}`);
        continue;
      }
      if (bot.role === "muse" && !this.ctx.config.muse.enabled) {
        warnings.push(`Muse 当前已禁用，已跳过${noSwapSuffix}`);
        continue;
      }
      if (params.allowedAgentIds && !params.allowedAgentIds.includes(bot.paperclipAgentId)) {
        warnings.push(
          params.context === "root" && params.projectAlias
            ? `${bot.displayName ?? bot.role} 不在项目 ${params.projectAlias} 授权成员列表中，已跳过。`
            : `${bot.displayName ?? bot.role} 未获本项目授权，已跳过。`
        );
        continue;
      }
      if (params.maxParticipants !== undefined && eligible.length >= params.maxParticipants) {
        warnings.push(
          `超过单次讨论人数上限 (${params.maxParticipants})，已跳过 ${bot.displayName ?? bot.role}。`
        );
        continue;
      }
      if (bot.role === "muse" && params.museCheck) {
        const museDecision = await this.ctx.museGate.prepareDispatch(params.museCheck);
        if (!museDecision.allowed) {
          warnings.push(
            `Muse 未通过 A08 就绪/脱敏校验（${museDecision.blockingReasons.join(", ")}），已跳过${noSwapSuffix}`
          );
          continue;
        }
      }
      eligible.push({ bot, agentId: bot.paperclipAgentId });
    }

    return { eligible, warnings };
  }

  private getDeliveryStepMap(eventKey: string): Map<string, InboundDeliveryRecord> {
    const rows = this.ctx.store.listInboundDeliveries(eventKey);
    return new Map(rows.map((r) => [r.recipientKey, r]));
  }

  private extractExplicitBotMentions(msg: DiscordMessage): ParsedBotMentions {
    const rawMentions = msg.mentions ?? [];

    let paperclipMentioned = false;
    const agentBots: BotConfig[] = [];
    const seenRoles = new Set<BotRole>();

    for (const user of rawMentions) {
      const bot = findBotByUserId(this.ctx.config, user.id);
      if (!bot) continue;

      // Require explicit <@botUserId> / <@!botUserId> tag in content unconditionally so
      // quote-reply automatic mentions (even when referenced_message is null/deleted) never trigger.
      const explicitTagRe = new RegExp(`<@!?${bot.botUserId}>`);
      if (!explicitTagRe.test(msg.content)) {
        continue;
      }

      if (seenRoles.has(bot.role)) continue;
      seenRoles.add(bot.role);

      if (bot.role === "paperclip") {
        paperclipMentioned = true;
      } else {
        agentBots.push(bot);
      }
    }

    let cleanedText = msg.content;
    for (const bot of [this.ctx.config.bots.paperclip, ...agentBots]) {
      cleanedText = cleanedText.replace(new RegExp(`<@!?${bot.botUserId}>`, "g"), "");
    }
    cleanedText = cleanedText.trim();

    return { paperclipMentioned, agentBots, cleanedText };
  }

  private async handleParentChannelMessage(params: {
    eventKey: string;
    leaseOwner: string;
    isRecovery: boolean;
    msg: DiscordMessage;
    mentions: ParsedBotMentions;
  }): Promise<InboundHandleResult> {
    const { eventKey, leaseOwner, isRecovery, msg, mentions } = params;
    const nowIso = this.ctx.nowIso();

    // DESIGN.md §0: No mention on channel root -> do not trigger
    if (!mentions.paperclipMentioned && mentions.agentBots.length === 0) {
      this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "ignored", nowIso);
      return {
        action: "ignored",
        outcome: "ignored",
        reason: "no_bot_mentioned_in_root",
        eventKey
      };
    }

    // @Paperclip alone -> Help response
    if (mentions.paperclipMentioned && mentions.agentBots.length === 0) {
      this.ctx.store.ensureInboundDeliverySteps(eventKey, ["send_help"], nowIso);
      const helpStep = this.getDeliveryStepMap(eventKey).get("send_help");
      if (helpStep && helpStep.status !== "completed") {
        const helpText = [
          "[系统摘要] Paperclip 协作助手使用说明：",
          "- 频道内直接 `@Antigravity` / `@Codex` + 需求：创建**只读**咨询/讨论任务并开串（不会修改代码）。",
          "- 同时 `@` 多名 Agent：创建一个共享讨论串（`discuss` 模式，最多两轮交叉讨论）。",
          "- 开发写入必须显式执行 `/task project:<别名> mode:develop request:<需求>`。",
          "- 讨论串内：`/status` 查看状态，`/pause` 暂停，`/resume` 恢复，`/note` 补充说明（Message Content Intent 未开时可用）。"
        ].join("\n");
        const posted = await this.ctx.discord.postMessage("paperclip", msg.channelId, {
          content: helpText
        });
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "send_help",
          "completed",
          { resultRef: posted.id },
          this.ctx.nowIso()
        );
        this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "completed", this.ctx.nowIso());
        return { action: "help_sent", outcome: "processed", eventKey };
      }
      this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "completed", this.ctx.nowIso());
      return {
        action: "replayed_resumed",
        outcome: "duplicate_ignored",
        eventKey,
        reason: "help_already_sent"
      };
    }

    // Route a sole explicit Muse request to its unique allowlisted research project.
    const projects = Object.entries(this.ctx.config.projects);
    const museId = this.ctx.config.bots.muse?.paperclipAgentId;
    const museOnly = mentions.agentBots.length === 1 && mentions.agentBots[0]?.role === "muse";
    const researchProjects = projects.filter(([, p]) => museId && p.allowedAgentIds.includes(museId));
    const localProject = this.ctx.config.muse.enabled && museId && projects.length > 1
      ? projects.find(([, p]) => !p.allowedAgentIds.includes(museId)) : projects[0];
    const projectEntry = museOnly && this.ctx.config.muse.enabled && researchProjects.length === 1
      ? researchProjects[0] : localProject;
    if (!projectEntry) {
      this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "ignored", nowIso);
      return { action: "blocked", outcome: "blocked", reason: "no_project_configured", eventKey };
    }
    const [projectAlias, project] = projectEntry;

    // Partition mentioned agents into available authorized targets vs unavailable/disabled targets
    const { eligible: availableAgents, warnings } = await this.filterEligibleMentionedBots({
      bots: mentions.agentBots,
      allowedAgentIds: project.allowedAgentIds,
      projectAlias,
      maxParticipants: project.maxDiscussParticipants ?? 3,
      museCheck: {
        companyId: project.companyId,
        brief: mentions.cleanedText,
        approvedResearchBrief: museOnly && researchProjects.length === 1,
        actorId: msg.author.id
      },
      context: "root"
    });

    if (availableAgents.length === 0) {
      this.ctx.store.ensureInboundDeliverySteps(eventKey, ["warn_no_available"], nowIso);
      const warnStep = this.getDeliveryStepMap(eventKey).get("warn_no_available");
      if (warnStep && warnStep.status !== "completed") {
        await this.ctx.discord.postMessage("paperclip", msg.channelId, {
          content: `[系统摘要] 无法创建任务：\n- ${warnings.join("\n- ")}`
        });
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "warn_no_available",
          "completed",
          undefined,
          this.ctx.nowIso()
        );
      }
      this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "completed", this.ctx.nowIso());
      return { action: "blocked", outcome: "blocked", reason: "no_available_agents", eventKey, warnings };
    }

    // Build durable multi-step plan (replay/recovery resumes ONLY incomplete steps!)
    const recipientKeys = [
      "create_root_issue",
      "create_thread",
      "promote_root_issue",
      ...availableAgents.map((a) => `wake:${a.agentId}`)
    ];
    this.ctx.store.ensureInboundDeliverySteps(eventKey, recipientKeys, nowIso);

    const primaryAgentId = availableAgents[0]!.agentId;
    const participantIds = availableAgents.map((a) => a.agentId);
    const isMultiParticipant = availableAgents.length > 1;
    const humanPaperclipUserId =
      this.ctx.config.discord.humanUserMap?.[msg.author.id]?.paperclipUserId;

    const cleanRequest = mentions.cleanedText || "(未提供正文，请查看讨论串上下文)";
    const redactedRequest = redactText(cleanRequest).text;
    const titlePrefix = isMultiParticipant ? "[Discuss]" : "[Read-Only Consult]";
    const issueTitle = `${titlePrefix} ${redactedRequest.slice(0, 72)}`;

    // Step 1: create_root_issue (re-read persisted lease/artifacts & deliveries BEFORE creating!)
    let leaseState = this.ctx.store.getInboundEventLease(eventKey);
    let stepMap = this.getDeliveryStepMap(eventKey);
    let createIssueStep = stepMap.get("create_root_issue")!;
    let rootIssueId =
      leaseState?.createdIssueId ??
      leaseState?.rootIssueId ??
      createIssueStep.resultRef ??
      null;

    if (!rootIssueId) {
      try {
        const created = await this.ctx.paperclip.createIssue({
          companyId: project.companyId,
          projectId: project.projectId,
          title: issueTitle,
          description: museOnly ? "[只读研究]\n" + redactedRequest : [
            `模式: discuss（只读咨询/讨论，禁止写代码、禁止推送或部署）`,
            `项目别名: ${projectAlias} (${project.repoAlias})`,
            `发起人 Discord ID: ${msg.author.id}`,
            `授权参与者: ${participantIds.join(", ")}`,
            ``,
            `需求内容:`,
            redactedRequest
          ].join("\n"),
          status: "backlog",
          idempotencyKey: `disc-root:${eventKey}`,
          // Set lead assignee ONCE on creation; multi-agent wakeups NEVER loop PATCH assigneeAgentId!
          assigneeAgentId: isMultiParticipant && project.separateDiscussionTasks === true && this.ctx.paperclip instanceof PaperclipHttpClient ? undefined : primaryAgentId,
          responsibleUserId: humanPaperclipUserId,
          metadata: museOnly ? { mode: "discuss", readOnly: true } : {
            source: "discord_root_mention",
            mode: "discuss",
            readOnly: true,
            projectAlias,
            discordEventKey: eventKey
          }
        });
        rootIssueId = created.issue.id;
        // Persist artifact IMMEDIATELY so any crash/replay NEVER creates a second issue
        this.ctx.store.recordInboundArtifacts(
          eventKey,
          { createdIssueId: rootIssueId },
          this.ctx.nowIso()
        );
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "create_root_issue",
          "completed",
          { resultRef: rootIssueId },
          this.ctx.nowIso()
        );
      } catch (err) {
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "create_root_issue",
          "failed",
          { lastError: err instanceof Error ? err.message : String(err) },
          this.ctx.nowIso()
        );
        throw err;
      }
    } else if (createIssueStep.status !== "completed") {
      // Artifact already persisted before a prior crash — mark step completed without creating again
      this.ctx.store.recordInboundArtifacts(
        eventKey,
        { createdIssueId: rootIssueId },
        this.ctx.nowIso()
      );
      this.ctx.store.markInboundDeliveryStatus(
        eventKey,
        "create_root_issue",
        "completed",
        { resultRef: rootIssueId },
        this.ctx.nowIso()
      );
    }

    if (!rootIssueId) {
      throw new Error("Missing rootIssueId after create_root_issue step");
    }

    this.ctx.store.renewInboundEventLease(
      eventKey,
      leaseOwner,
      this.ctx.nowIso(),
      DEFAULT_INBOUND_LEASE_TTL_MS
    );

    // Step 2: create_thread (re-read persisted createdThreadId + thread_bindings BEFORE creating!)
    leaseState = this.ctx.store.getInboundEventLease(eventKey);
    stepMap = this.getDeliveryStepMap(eventKey);
    const createThreadStep = stepMap.get("create_thread")!;
    const existingBinding = this.ctx.store.getThreadBindingByRootIssueId(rootIssueId);
    let threadId =
      leaseState?.createdThreadId ??
      leaseState?.threadId ??
      existingBinding?.threadId ??
      createThreadStep.resultRef ??
      null;

    if (!threadId) {
      try {
        const createdThread = await this.ctx.discord.createThread(
          msg.channelId,
          `${projectAlias} · ${redactedRequest.slice(0, 60)}`,
          { startMessageId: msg.id }
        );
        threadId = createdThread.id;
        // Persist artifact IMMEDIATELY before binding so crash recovery NEVER creates a second thread
        this.ctx.store.recordInboundArtifacts(
          eventKey,
          { createdThreadId: threadId },
          this.ctx.nowIso()
        );
      } catch (err) {
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "create_thread",
          "failed",
          { lastError: err instanceof Error ? err.message : String(err) },
          this.ctx.nowIso()
        );
        throw err;
      }
    } else {
      this.ctx.store.recordInboundArtifacts(
        eventKey,
        { createdThreadId: threadId },
        this.ctx.nowIso()
      );
    }

    if (!this.ctx.store.getThreadBindingByThreadId(threadId)) {
      this.ctx.store.upsertThreadBinding({
        threadId,
        guildId: msg.guildId!,
        parentChannelId: msg.channelId,
        companyId: project.companyId,
        projectAlias,
        projectId: project.projectId,
        rootIssueId,
        mode: "discuss",
        status: "unstarted",
        discussRound: 1,
        discussParticipants: participantIds,
        discussRespondedInRound: [],
        lastInboundDiscordMessageId: msg.id,
        nowIso: this.ctx.nowIso()
      });
    }

    if (createThreadStep.status !== "completed") {
      this.ctx.store.markInboundDeliveryStatus(
        eventKey,
        "create_thread",
        "completed",
        { resultRef: threadId },
        this.ctx.nowIso()
      );
    }

    this.ctx.store.renewInboundEventLease(
      eventKey,
      leaseOwner,
      this.ctx.nowIso(),
      DEFAULT_INBOUND_LEASE_TTL_MS
    );

    // Step 3: promote_root_issue (re-read step & issue BEFORE promoting!)
    stepMap = this.getDeliveryStepMap(eventKey);
    const promoteStep = stepMap.get("promote_root_issue")!;
    if (promoteStep.status !== "completed") {
      try {
        const latestIssue = await this.ctx.paperclip.getIssue(rootIssueId);
        if (latestIssue.status === "backlog") {
          await this.ctx.paperclip.promoteIssue(rootIssueId, latestIssue.statusVersion, "todo");
        }
        if (threadId) {
          this.ctx.store.updateThreadBindingState(
            threadId,
            {
              status: "active",
              rootIssueIdentifier: latestIssue.identifier ?? null
            },
            this.ctx.nowIso()
          );
        }
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "promote_root_issue",
          "completed",
          { resultRef: "todo" },
          this.ctx.nowIso()
        );
      } catch (err) {
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "promote_root_issue",
          "failed",
          { lastError: err instanceof Error ? err.message : String(err) },
          this.ctx.nowIso()
        );
        throw err;
      }
    }

    // Step 4: P1-04 non-clobbering per-recipient wakeups (re-read delivery row BEFORE each wakeup!)
    const wokenAgentIds: string[] = [];
    const wakeupReceipts: ParticipantDispatchResult[] = [];
    const wakeupNotices: string[] = [];

    for (const target of availableAgents) {
      const key = `wake:${target.agentId}`;
      const step = this.getDeliveryStepMap(eventKey).get(key);
      if (step?.status === "completed") continue;

      this.ctx.store.renewInboundEventLease(
        eventKey,
        leaseOwner,
        this.ctx.nowIso(),
        DEFAULT_INBOUND_LEASE_TTL_MS
      );

      try {
        const dispatchRes = await this.ctx.dispatchParticipantWakeup({
          rootIssueId,
          agentId: target.agentId,
          promotedAssignedIssue: !isMultiParticipant && target.agentId === primaryAgentId,
          reason: isMultiParticipant ? "discord_discuss_round_1" : "discord_consult_mention",
          mode: "discuss",
          participantRole: target.bot.role,
          isMultiParticipant,
          assignTarget: !isMultiParticipant,
          idempotencyKey: `disc-wake:${eventKey}:${target.agentId}`,
          companyId: project.companyId,
          projectId: project.projectId,
          projectAlias,
          responsibleUserId: humanPaperclipUserId,
          threadId,
          delegationTitle: `[Discuss · ${target.bot.displayName ?? target.bot.role}] ${redactedRequest.slice(0, 56)}`,
          delegationDescription: [
            `模式: discuss（只读讨论子任务，禁止写代码、禁止推送或部署）`,
            `父任务: ${rootIssueId}`,
            `项目别名: ${projectAlias} (${project.repoAlias})`,
            `需求内容:`,
            redactedRequest
          ].join("\n")
        });

        wakeupReceipts.push(dispatchRes);
        if (dispatchRes.receipt.woken) {
          wokenAgentIds.push(target.agentId);
        }
        if (dispatchRes.notice) {
          wakeupNotices.push(dispatchRes.notice);
        }

        const resultRef = this.formatWakeupDeliveryResultRef(dispatchRes);

        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          key,
          "completed",
          { resultRef },
          this.ctx.nowIso()
        );
      } catch (err) {
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          key,
          "failed",
          { lastError: err instanceof Error ? err.message : String(err) },
          this.ctx.nowIso()
        );
        throw err;
      }
    }

    // Step 5: Post warnings & skipped-wakeup notices (re-read step before posting)
    const allWarnings = [...warnings, ...wakeupNotices];
    if (allWarnings.length > 0 && threadId) {
      this.ctx.store.ensureInboundDeliverySteps(eventKey, ["post_warnings"], this.ctx.nowIso());
      const warnStep = this.getDeliveryStepMap(eventKey).get("post_warnings");
      if (warnStep && warnStep.status !== "completed") {
        await this.ctx.discord.postMessage("paperclip", threadId, {
          content: `[系统摘要] 分派提醒：\n- ${allWarnings.join("\n- ")}`
        });
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "post_warnings",
          "completed",
          undefined,
          this.ctx.nowIso()
        );
      }
    }

    this.ctx.store.recordInboundArtifacts(
      eventKey,
      { createdIssueId: rootIssueId, createdThreadId: threadId },
      this.ctx.nowIso()
    );
    this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "completed", this.ctx.nowIso());
    this.ctx.store.appendAuditLog({
      action: isRecovery ? "inbound_root_replayed" : "inbound_root_created",
      actorType: "human",
      actorId: msg.author.id,
      issueId: rootIssueId,
      threadId,
      outcome: "ok",
      detail: {
        participants: participantIds,
        wokenAgentIds,
        wakeupStates: wakeupReceipts.map((r) => ({
          agentId: r.agentId,
          targetIssueId: r.targetIssueId,
          delegatedChildIssueId: r.delegatedChildIssueId,
          strategy: r.strategy,
          requested: r.receipt.requested,
          assigned: r.receipt.assigned,
          accepted: r.receipt.accepted,
          skipped: r.receipt.skipped,
          skipReason: r.receipt.skipReason,
          runningConfirmed: r.receipt.runningConfirmed
        })),
        warnings: allWarnings
      },
      nowIso: this.ctx.nowIso()
    });

    return {
      action: isRecovery ? "replayed_resumed" : "task_created",
      outcome: isRecovery ? "replayed_resumed" : "processed",
      eventKey,
      issueId: rootIssueId,
      threadId: threadId ?? undefined,
      wokenAgentIds,
      wakeupReceipts,
      warnings: allWarnings.length > 0 ? allWarnings : undefined
    };
  }

  private async handleThreadMessage(params: {
    eventKey: string;
    leaseOwner: string;
    isRecovery: boolean;
    msg: DiscordMessage;
    binding: ThreadBinding;
    mentions: ParsedBotMentions;
  }): Promise<InboundHandleResult> {
    const { eventKey, leaseOwner, isRecovery, msg, binding, mentions } = params;
    const nowIso = this.ctx.nowIso();

    // R3-04: Unified live issue scope guard BEFORE writing any comment or waking any agent!
    const scope = await this.ctx.verifyLiveIssueScope(binding);
    const scopePhase = isRecovery ? "recovery_replay" : "live_inbound";
    if (scope.status === "out_of_scope") {
      const rejectedAt = this.ctx.nowIso();
      this.ctx.store.releaseInboundEventLease(
        eventKey,
        leaseOwner,
        "ignored",
        rejectedAt,
        scope.reason
      );
      this.auditInboundScopeCheck({
        binding,
        scope,
        phase: scopePhase,
        actorType: "human",
        actorId: msg.author.id,
        eventKey,
        messageId: msg.id,
        nowIso: rejectedAt
      });
      return {
        action: "ignored",
        outcome: "ignored",
        reason: scope.reason,
        eventKey,
        issueId: binding.rootIssueId,
        threadId: binding.threadId
      };
    }

    if (scope.status === "unavailable") {
      const safeScopeError = this.auditInboundScopeCheck({
        binding,
        scope,
        phase: scopePhase,
        actorType: "system",
        actorId: "coordinator",
        eventKey,
        messageId: msg.id
      });
      // Fail closed & keep recoverable: executeWithDurableLease releases lease as "failed"
      // without advancing lastInboundDiscordMessageId or lastRestScannedDiscordMessageId.
      throw new Error(`scope_check_unavailable: ${safeScopeError ?? scope.error}`);
    }

    // A Paperclip comment can wake its assignee even without an explicit wake call.
    // Do not write a follow-up to a Muse issue before checking this boundary.
    const museId = this.ctx.config.bots.muse?.paperclipAgentId;
    if ((museId && (binding.discussParticipants.includes(museId) || scope.issue.assigneeAgentId === museId))
      || (this.ctx.config.muse.enabled && mentions.agentBots.some(bot => bot.role === "muse"))) {
      await this.ctx.discord.postMessage("paperclip", binding.threadId, {
        content: "[系统摘要] Muse 未通过 A08 就绪/脱敏校验。请在主频道单独 @Muse 发起新的脱敏简报。"
      });
      this.ctx.store.releaseInboundEventLease(eventKey, leaseOwner, "ignored", nowIso);
      return { action: "blocked", outcome: "blocked", reason: "muse_research_only", eventKey };
    }

    const project = scope.project;
    const { eligible: targetAgents, warnings } = await this.filterEligibleMentionedBots({
      bots: mentions.agentBots,
      allowedAgentIds: project?.allowedAgentIds,
      context: "thread"
    });

    const recipientKeys = [
      "post_human_comment",
      ...targetAgents.map((t) => `wake:${t.agentId}`)
    ];
    this.ctx.store.ensureInboundDeliverySteps(eventKey, recipientKeys, nowIso);
    this.ctx.store.recordInboundArtifacts(
      eventKey,
      { createdIssueId: binding.rootIssueId, createdThreadId: binding.threadId },
      nowIso
    );

    // Step 1: Write authorized human follow-up back to the SAME Paperclip root issue
    const commentStep = this.getDeliveryStepMap(eventKey).get("post_human_comment")!;
    if (commentStep.status !== "completed") {
      const humanPaperclipUserId =
        this.ctx.config.discord.humanUserMap?.[msg.author.id]?.paperclipUserId ?? "unmapped";
      const cursor = this.ctx.store.getIssueCursor(binding.rootIssueId);
      const redactedContent = redactText(msg.content).text;
      const body = [
        `[Discord 人工补充 | discordUser:${msg.author.id} | paperclipUser:${humanPaperclipUserId}]`,
        redactedContent
      ].join("\n");

      try {
        const posted = await this.ctx.postCommentWithCursorRetry(binding.rootIssueId, {
          body,
          idempotencyKey: `disc-reply:${eventKey}`,
          afterCommentId: cursor?.lastCommentId ?? "none",
          labels: {
            pdt_source: "discord_human",
            discord_user_id: msg.author.id
          }
        });
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "post_human_comment",
          "completed",
          { resultRef: posted.id },
          this.ctx.nowIso()
        );
      } catch (err) {
        if (this.ctx.isPausedCommentConflictError(err)) {
          this.ctx.store.markInboundDeliveryStatus(
            eventKey,
            "post_human_comment",
            "failed",
            { lastError: err.message },
            this.ctx.nowIso()
          );
          // Release as failed (NOT completed!) and do NOT advance inbound watermark
          // so backfillInboundThreads recovers this message after /resume!
          this.ctx.store.releaseInboundEventLease(
            eventKey,
            leaseOwner,
            "failed",
            this.ctx.nowIso(),
            err.message
          );
          await this.ctx.sendSafePaperclipAlert(
            binding.threadId,
            `[系统摘要] 当前任务可能处于暂停状态，人工补充写入被 Paperclip 拒绝（HTTP 409）。请先确认状态或执行 /resume。`
          );
          return {
            action: "blocked",
            outcome: "blocked",
            reason: "paperclip_comment_409_paused",
            eventKey,
            issueId: binding.rootIssueId,
            threadId: binding.threadId
          };
        }
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "post_human_comment",
          "failed",
          { lastError: err instanceof Error ? err.message : String(err) },
          this.ctx.nowIso()
        );
        throw err;
      }
    }

    // Step 2: Targeted @Agent wake ONLY for explicitly mentioned authorized agent(s) (A09, P1-04)
    const wokenAgentIds: string[] = [];
    const wakeupReceipts: ParticipantDispatchResult[] = [];
    const wakeupNotices: string[] = [];
    const isMultiParticipant = targetAgents.length > 1 || binding.mode === "discuss";

    for (const target of targetAgents) {
      const key = `wake:${target.agentId}`;
      const step = this.getDeliveryStepMap(eventKey).get(key);
      if (step?.status === "completed") continue;

      this.ctx.store.renewInboundEventLease(
        eventKey,
        leaseOwner,
        this.ctx.nowIso(),
        DEFAULT_INBOUND_LEASE_TTL_MS
      );

      try {
        // R2-03 / R3-06: Resolve ONLY a persisted, live-verified delegated child task —
        // NEVER infer from sibling subtasks, and FAIL CLOSED on transient lookup errors!
        const delegatedLookup = await this.ctx.resolveVerifiedDelegatedChildTask({
          rootIssueId: binding.rootIssueId,
          participantAgentId: target.agentId,
          companyId: binding.companyId,
          projectId: binding.projectId,
          threadId: binding.threadId
        });

        if (delegatedLookup.status === "lookup_unavailable") {
          throw new DelegatedChildLookupUnavailableError({
            rootIssueId: binding.rootIssueId,
            participantAgentId: target.agentId,
            childIssueId: delegatedLookup.childIssueId,
            causeMessage: delegatedLookup.error
          });
        }

        const verifiedDelegatedChild =
          delegatedLookup.status === "verified" ? delegatedLookup.child : null;

        const dispatchRes = await this.ctx.dispatchParticipantWakeup({
          rootIssueId: binding.rootIssueId,
          agentId: target.agentId,
          delegationDescription: "只读讨论，回应用户的最新问题：" + redactText(mentions.cleanedText).text,
          reason: "discord_thread_mention",
          mode: binding.mode,
          participantRole: target.bot.role,
          isMultiParticipant,
          // Avoid overwriting root assigneeAgentId on in-thread mention when wakeAgent is available
          assignTarget: false,
          checkExistingChild: false,
          verifiedDelegatedChild,
          idempotencyKey: `disc-thread-wake:${eventKey}:${target.agentId}`,
          companyId: binding.companyId,
          projectId: binding.projectId,
          projectAlias: binding.projectAlias,
          threadId: binding.threadId
        });
        wakeupReceipts.push(dispatchRes);
        if (dispatchRes.receipt.woken) {
          wokenAgentIds.push(target.agentId);
        }
        if (dispatchRes.notice) {
          wakeupNotices.push(dispatchRes.notice);
        }
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          key,
          "completed",
          { resultRef: this.formatWakeupDeliveryResultRef(dispatchRes) },
          this.ctx.nowIso()
        );
      } catch (err) {
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          key,
          "failed",
          { lastError: err instanceof Error ? err.message : String(err) },
          this.ctx.nowIso()
        );
        throw err;
      }
    }

    // Step 3: Post warnings / skipped-wakeup notices once
    const postWarningsList = [...warnings, ...wakeupNotices];
    if (postWarningsList.length > 0) {
      this.ctx.store.ensureInboundDeliverySteps(eventKey, ["post_warnings"], this.ctx.nowIso());
      const warnStep = this.getDeliveryStepMap(eventKey).get("post_warnings");
      if (warnStep && warnStep.status !== "completed") {
        await this.ctx.discord.postMessage("paperclip", binding.threadId, {
          content: `[系统摘要] 串内提及提醒：\n- ${postWarningsList.join("\n- ")}`
        });
        this.ctx.store.markInboundDeliveryStatus(
          eventKey,
          "post_warnings",
          "completed",
          undefined,
          this.ctx.nowIso()
        );
      }
    }

    const allWarnings = [...warnings, ...wakeupNotices];
    const completedAt = this.ctx.nowIso();

    // R2-02: Release the event lease as "completed" FIRST, then recompute the contiguous watermark.
    // Because recomputeContiguousInboundWatermark checks getOldestIncompleteThreadMessageId(threadId),
    // a newer succeeded message NEVER advances the watermark past an earlier failed/incomplete one!
    const leaseReleased = this.ctx.store.releaseInboundEventLease(
      eventKey,
      leaseOwner,
      "completed",
      completedAt
    );
    if (leaseReleased) {
      this.ctx.store.recomputeContiguousInboundWatermark(binding.threadId, msg.id, completedAt);
    }

    this.ctx.store.appendAuditLog({
      action: isRecovery ? "thread_reply_replayed" : "thread_reply_recorded",
      actorType: "human",
      actorId: msg.author.id,
      issueId: binding.rootIssueId,
      threadId: binding.threadId,
      outcome: "ok",
      detail: { wokenAgentIds, warnings: allWarnings },
      nowIso: completedAt
    });

    return {
      action: isRecovery ? "replayed_resumed" : "thread_reply_recorded",
      outcome: isRecovery ? "replayed_resumed" : "processed",
      eventKey,
      issueId: binding.rootIssueId,
      threadId: binding.threadId,
      wokenAgentIds,
      wakeupReceipts,
      warnings: allWarnings.length > 0 ? allWarnings : undefined
    };
  }

  // ---------- P1-02 Paginated Inbound Discord Thread Backfill (>100 messages) ----------

  async backfillInboundThreads(): Promise<number> {
    const initialBindings = this.ctx.store.listThreadBindings();
    const activeThreadIds = new Set(
      initialBindings
        .filter(
          (b) => b.status !== "completed" && b.status !== "failed_init" && b.status !== "paused"
        )
        .map((b) => b.threadId)
    );

    // R2-02: Recover incomplete/failed thread replies from SQLite BEFORE paging Discord REST
    // so failed messages are never hidden even when backfillInboundThreads() is invoked directly.
    const failedInRecoveryPass = new Set<string>();
    let processed = await this.recoverIncompleteInboundEvents({
      targetKinds: ["thread_reply"],
      threadIds: activeThreadIds,
      failedEventKeys: failedInRecoveryPass
    });

    // Reload bindings after recovery so each binding reflects the updated contiguous watermark
    const bindings = this.ctx.store.listThreadBindings();
    const paperclipHasContent = this.ctx.config.bots.paperclip.hasMessageContentIntent !== false;

    for (const binding of bindings) {
      if (
        binding.status === "completed" ||
        binding.status === "failed_init" ||
        binding.status === "paused"
      ) {
        continue;
      }

      // R3-04: Verify live issue scope BEFORE scanning or writing for this thread!
      const threadScope = await this.ctx.verifyLiveIssueScope(binding);
      if (threadScope.status !== "authorized") {
        // Out-of-scope or transient unavailable: fail closed, never advance REST cursor!
        this.auditInboundScopeCheck({
          binding,
          scope: threadScope,
          phase: "backfill",
          actorType: "system",
          actorId: "coordinator"
        });
        continue;
      }
      if (threadScope.issue.status === "paused") {
        continue;
      }

      // R3-05: Always paginate strictly from the dedicated REST scanned cursor
      // (`lastRestScannedDiscordMessageId`), NEVER from live Gateway `lastInboundDiscordMessageId`!
      // Use "0" when null so Discord REST paginates forward from the oldest message in the thread.
      let pageCursor: string = binding.lastRestScannedDiscordMessageId ?? "0";

      for (let pageIndex = 0; pageIndex < INBOUND_BACKFILL_MAX_PAGES; pageIndex += 1) {
        let page: DiscordMessage[];
        try {
          page = await this.ctx.discord.listChannelMessages("paperclip", binding.threadId, {
            after: pageCursor,
            limit: INBOUND_BACKFILL_PAGE_SIZE
          });
        } catch {
          break;
        }

        if (page.length === 0) {
          break;
        }

        // Normalize ascending BigInt snowflake order across the page
        const sorted = [...page].sort((a, b) => compareDiscordSnowflakes(a.id, b.id));
        let stoppedOnFailure = false;
        let lastPageId: string | null = null;
        let highestScannedInPage: string | null = null;

        for (const m of sorted) {
          lastPageId = m.id;
          const messageWithGuild: DiscordMessage = {
            ...m,
            guildId: m.guildId ?? binding.guildId
          };

          const msgEventKey = makeInboundEventKey(
            messageWithGuild.guildId ?? binding.guildId,
            messageWithGuild.channelId,
            messageWithGuild.id
          );
          if (failedInRecoveryPass.has(msgEventKey)) {
            // Already attempted & failed during this backfill pass; stop advancing cleanly
            stoppedOnFailure = true;
            break;
          }

          try {
            const res = await this.handleInboundMessage({
              receivedByBot: "paperclip",
              receiverHasMessageContentIntent: paperclipHasContent,
              message: messageWithGuild
            });

            if (
              (res.action === "blocked" && res.reason === "paperclip_comment_409_paused") ||
              res.action === "deferred_content_missing"
            ) {
              // Stop advancing past a paused or content-missing message so it remains recoverable
              stoppedOnFailure = true;
              break;
            }

            if (res.action === "ignored" && res.reason && SCOPE_MISMATCH_REASONS.has(res.reason)) {
              // Out-of-scope detected mid-page: stop scanning this thread cleanly
              stoppedOnFailure = true;
              break;
            }

            if (
              res.action === "thread_reply_recorded" ||
              (res.action === "replayed_resumed" && res.outcome !== "duplicate_ignored")
            ) {
              processed += 1;
            }

            highestScannedInPage = m.id;
          } catch {
            // Do not skip past an erroring message (including scope_check_unavailable);
            // next backfill will resume cleanly from strictly before this message
            stoppedOnFailure = true;
            break;
          }
        }

        if (highestScannedInPage) {
          this.ctx.store.advanceRestScannedWatermark(
            binding.threadId,
            highestScannedInPage,
            this.ctx.nowIso()
          );
        }

        if (stoppedOnFailure) {
          break;
        }
        if (page.length < INBOUND_BACKFILL_PAGE_SIZE) {
          break;
        }
        if (!lastPageId || compareDiscordSnowflakes(lastPageId, pageCursor) <= 0) {
          break;
        }
        pageCursor = lastPageId;
      }
    }

    return processed;
  }

  /**
   * P1-01 / R2-02 Crash & failure recovery helper: resumes incomplete parent-channel AND
   * in-thread (`thread_reply`) inbound events whose execution lease expired or failed mid-flight.
   * Re-verifies current authorization, guild, thread binding, and live Paperclip issue state
   * BEFORE writing anything to Paperclip.
   */
  async recoverIncompleteInboundEvents(options?: {
    targetKinds?: ReadonlyArray<"root_mention" | "thread_reply">;
    threadIds?: ReadonlySet<string>;
    failedEventKeys?: Set<string>;
  }): Promise<number> {
    const incomplete = this.ctx.store.listIncompleteInboundEvents(this.ctx.nowIso());
    const allowedKinds = options?.targetKinds ? new Set(options.targetKinds) : null;
    let resumedCount = 0;

    for (const ev of incomplete) {
      if (!ev.contentComplete) {
        continue;
      }

      const isRootMention = ev.targetKind === "root_mention";
      const isThreadReply =
        ev.targetKind === "thread_reply" || ev.targetKind === "thread_message";
      if (!isRootMention && !isThreadReply) {
        continue;
      }
      if (allowedKinds) {
        const normalizedKind = isRootMention ? "root_mention" : "thread_reply";
        if (!allowedKinds.has(normalizedKind)) {
          continue;
        }
      }
      if (
        isThreadReply &&
        options?.threadIds &&
        !options.threadIds.has(ev.threadId ?? ev.channelId)
      ) {
        continue;
      }

      // Re-verify live authorization & guild BEFORE writing anything to Paperclip
      if (Boolean(findBotByUserId(this.ctx.config, ev.authorDiscordUserId))) {
        this.abandonIncompleteInboundEvent(
          ev,
          "non_human_or_bot_echo",
          this.ctx.nowIso(),
          isThreadReply
        );
        continue;
      }
      if (ev.guildId !== this.ctx.config.discord.guildId) {
        this.abandonIncompleteInboundEvent(
          ev,
          "unauthorized_guild",
          this.ctx.nowIso(),
          isThreadReply
        );
        continue;
      }
      if (!this.ctx.config.discord.allowedHumanDiscordUserIds.includes(ev.authorDiscordUserId)) {
        this.abandonIncompleteInboundEvent(
          ev,
          "authorization_revoked",
          this.ctx.nowIso(),
          isThreadReply
        );
        continue;
      }

      if (isRootMention) {
        if (ev.channelId !== this.ctx.config.discord.parentChannelId) {
          this.abandonIncompleteInboundEvent(
            ev,
            "unauthorized_channel",
            this.ctx.nowIso(),
            false
          );
          continue;
        }
      } else {
        const threadId = ev.threadId ?? ev.channelId;
        const binding = this.ctx.store.getThreadBindingByThreadId(threadId);
        if (!binding) {
          this.abandonIncompleteInboundEvent(
            ev,
            "thread_binding_missing",
            this.ctx.nowIso(),
            true
          );
          continue;
        }
        if (ev.rootIssueId && binding.rootIssueId !== ev.rootIssueId) {
          this.abandonIncompleteInboundEvent(
            ev,
            "target_issue_mismatch",
            this.ctx.nowIso(),
            true
          );
          continue;
        }
        if (binding.status === "completed" || binding.status === "failed_init") {
          this.abandonIncompleteInboundEvent(
            ev,
            "thread_binding_closed",
            this.ctx.nowIso(),
            true
          );
          continue;
        }
        if (binding.status === "paused") {
          // Keep failed/recoverable until resumed
          continue;
        }

        // R3-04: Unified live scope check during recovery BEFORE replaying any write/wake!
        const scope = await this.ctx.verifyLiveIssueScope(binding);
        if (scope.status !== "authorized") {
          this.auditInboundScopeCheck({
            binding,
            scope,
            phase: "recovery",
            actorType: scope.status === "out_of_scope" ? "human" : "system",
            actorId: scope.status === "out_of_scope" ? ev.authorDiscordUserId : "coordinator",
            eventKey: ev.eventKey,
            messageId: ev.messageId
          });
          if (scope.status === "out_of_scope") {
            this.abandonIncompleteInboundEvent(ev, scope.reason, this.ctx.nowIso(), true);
          } else {
            // Transient lookup error: preserve failed state & block REST backfill fallthrough!
            options?.failedEventKeys?.add(ev.eventKey);
          }
          continue;
        }
        if (scope.issue.status === "paused") {
          // Keep failed/recoverable until resumed
          options?.failedEventKeys?.add(ev.eventKey);
          continue;
        }
      }

      const reconstructed = this.reconstructDiscordMessageFromLease(ev);
      try {
        const res = await this.handleInboundMessage({
          receivedByBot: ev.receivedByBot ?? "paperclip",
          receiverHasMessageContentIntent: true,
          message: reconstructed
        });
        if (
          res.action === "task_created" ||
          res.action === "help_sent" ||
          res.action === "thread_reply_recorded" ||
          (res.action === "replayed_resumed" && res.outcome !== "duplicate_ignored")
        ) {
          resumedCount += 1;
        } else if (res.action === "blocked" && res.reason === "paperclip_comment_409_paused") {
          options?.failedEventKeys?.add(ev.eventKey);
        }
      } catch {
        // Leave failed/incomplete event isolated so other recovery steps continue
        options?.failedEventKeys?.add(ev.eventKey);
      }
    }

    return resumedCount;
  }

  private abandonIncompleteInboundEvent(
    ev: InboundEventLeaseRecord,
    reason: string,
    nowIso: string,
    isThreadReply: boolean
  ): void {
    const leaseOwner = `recovery-reject:${randomUUID()}`;
    const lease = this.ctx.store.acquireInboundEventLease({
      guildId: ev.guildId,
      channelId: ev.channelId,
      messageId: ev.messageId,
      authorId: ev.authorDiscordUserId,
      content: ev.content,
      hasFullContent: true,
      receivedByBot: ev.receivedByBot ?? "paperclip",
      leaseOwner,
      targetKind: ev.targetKind,
      threadId: ev.threadId,
      rootIssueId: ev.rootIssueId,
      rawMentionsJson: ev.rawMentionsJson,
      replyAuthorId: ev.replyAuthorId,
      nowIso,
      leaseTtlMs: DEFAULT_INBOUND_LEASE_TTL_MS
    });

    if (lease.outcome !== "acquired") {
      return;
    }

    const released = this.ctx.store.releaseInboundEventLease(
      ev.eventKey,
      leaseOwner,
      "ignored",
      nowIso,
      reason
    );
    if (!released) {
      return;
    }

    const threadId = ev.threadId ?? (isThreadReply ? ev.channelId : null);
    if (isThreadReply && threadId) {
      this.ctx.store.recomputeContiguousInboundWatermark(threadId, ev.messageId, nowIso);
    }

    this.ctx.store.appendAuditLog({
      action: "inbound_recovery_rejected",
      actorType: "human",
      actorId: ev.authorDiscordUserId,
      issueId: ev.rootIssueId ?? ev.createdIssueId ?? null,
      threadId,
      outcome: reason,
      detail: {
        eventKey: ev.eventKey,
        messageId: ev.messageId,
        channelId: ev.channelId,
        guildId: ev.guildId,
        targetKind: ev.targetKind,
        reason
      },
      nowIso
    });
  }

  private parseRawMentions(rawMentionsJson: string | null): DiscordUser[] | null {
    if (rawMentionsJson === null) {
      return null;
    }
    try {
      const parsed = JSON.parse(rawMentionsJson);
      if (!Array.isArray(parsed)) return [];
      const users: DiscordUser[] = [];
      for (const item of parsed) {
        if (!item || typeof item !== "object") continue;
        const rec = item as Record<string, unknown>;
        if (typeof rec.id !== "string" || rec.id.length === 0) continue;
        users.push({
          id: rec.id,
          username: typeof rec.username === "string" ? rec.username : "User",
          ...(typeof rec.bot === "boolean" ? { bot: rec.bot } : {}),
          ...(typeof rec.system === "boolean" ? { system: rec.system } : {}),
          ...(typeof rec.discriminator === "string"
            ? { discriminator: rec.discriminator }
            : {})
        });
      }
      return users;
    } catch {
      return [];
    }
  }

  private reconstructDiscordMessageFromLease(ev: InboundEventLeaseRecord): DiscordMessage {
    const persistedMentions = this.parseRawMentions(ev.rawMentionsJson);
    const mentions =
      persistedMentions !== null
        ? persistedMentions
        : getConfiguredBots(this.ctx.config)
            .filter((bot) => new RegExp(`<@!?${bot.botUserId}>`).test(ev.content))
            .map((bot) => ({
              id: bot.botUserId,
              username: bot.displayName ?? bot.role,
              bot: true
            }));

    return {
      id: ev.messageId,
      channelId: ev.channelId,
      guildId: ev.guildId,
      content: ev.content,
      author: {
        id: ev.authorDiscordUserId,
        username: "Human",
        bot: false
      },
      mentions,
      referencedMessage: ev.replyAuthorId
        ? {
            id: "recovered",
            author: {
              id: ev.replyAuthorId,
              username: "Author"
            }
          }
        : null,
      timestamp: ev.createdAt
    };
  }
}
