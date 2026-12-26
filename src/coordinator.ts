import { ApprovalWorkflow } from "./approval-workflow.js";
import {
  type ApprovalCardResult,
  type BotReconnectSummary,
  type CoordinatorContext,
  type CoordinatorOptions,
  createCoordinatorContext,
  type DiscussDispatchDrainSummary,
  type InboundHandleResult,
  type InteractionHandleResult,
  type OutboxDrainOptions,
  type OutboxDrainSummary,
  type ParticipantDispatchResult,
  type PostApprovalCardParams,
  type ReconcileApprovalStageResult,
  type ReconcileSummary
} from "./coordinator-context.js";
import { InboundRouter } from "./inbound-router.js";
import { OutboundSync } from "./outbound-sync.js";
import type {
  BotRole,
  DiscordInboundMessageEvent,
  DiscordInteraction,
  PaperclipIssue,
  ThreadBinding
} from "./types.js";

export type {
  ApprovalCardResult,
  BotReconnectSummary,
  CoordinatorOptions,
  DiscussDispatchDrainSummary,
  InboundHandleResult,
  InteractionHandleResult,
  OutboxDrainOptions,
  OutboxDrainSummary,
  ParticipantDispatchResult,
  PostApprovalCardParams,
  ReconcileApprovalStageResult,
  ReconcileSummary
};

/**
 * Thin facade coordinating inbound Discord routing (`InboundRouter`), outbound Paperclip
 * pagination & outbox delivery (`OutboundSync`), and governed commands / approval workflows
 * (`ApprovalWorkflow`) over a shared `CoordinatorContext`.
 */
export class TeamCoordinator {
  private readonly ctx: CoordinatorContext;
  private readonly approvalWorkflow: ApprovalWorkflow;
  private readonly inboundRouter: InboundRouter;
  private readonly outboundSync: OutboundSync;

  constructor(options: CoordinatorOptions) {
    this.ctx = createCoordinatorContext(options);
    this.approvalWorkflow = new ApprovalWorkflow(this.ctx);
    this.inboundRouter = new InboundRouter(this.ctx);
    this.outboundSync = new OutboundSync(this.ctx, this.approvalWorkflow);

    this.ctx.hooks.backfillInboundThreads = () => this.inboundRouter.backfillInboundThreads();
    this.ctx.hooks.reconcileDeliveryUnknown = (opts) =>
      this.outboundSync.reconcileDeliveryUnknown(opts);
    this.ctx.hooks.drainOutbox = (limit, opts) => this.outboundSync.drainOutbox(limit, opts);
  }

  // ---------- Inbound Discord Message Routing (A03, A04, A09, P1-01, P1-04) ----------

  handleInboundMessage(event: DiscordInboundMessageEvent): Promise<InboundHandleResult> {
    return this.inboundRouter.handleInboundMessage(event);
  }

  backfillInboundThreads(): Promise<number> {
    return this.inboundRouter.backfillInboundThreads();
  }

  recoverIncompleteInboundEvents(): Promise<number> {
    return this.inboundRouter.recoverIncompleteInboundEvents();
  }

  // ---------- Slash Commands, Human Acceptance Gate & Bot Lifecycle (A06, A07, A10, A11, P1-03, P1-05) ----------

  handleInteraction(interaction: DiscordInteraction): Promise<InteractionHandleResult> {
    return this.approvalWorkflow.handleInteraction(interaction);
  }

  recoverPendingTaskCreations(): Promise<number> {
    return this.approvalWorkflow.recoverPendingTaskCreations();
  }

  updateCandidateSha(
    threadId: string,
    candidateBaseSha: string | null,
    candidateHeadSha: string
  ): Promise<{ invalidatedChallenges: number }> {
    return this.approvalWorkflow.updateCandidateSha(threadId, candidateBaseSha, candidateHeadSha);
  }

  postApprovalCard(params: PostApprovalCardParams): Promise<ApprovalCardResult> {
    return this.approvalWorkflow.postApprovalCard(params);
  }

  reconcilePendingApprovalStage(
    binding: ThreadBinding,
    issue: PaperclipIssue
  ): Promise<ReconcileApprovalStageResult> {
    return this.approvalWorkflow.reconcilePendingApprovalStage(binding, issue);
  }

  drainPendingDiscussDispatches(threadId?: string): Promise<DiscussDispatchDrainSummary> {
    return this.approvalWorkflow.drainPendingDiscussDispatches(threadId);
  }

  handleBotDisconnect(role: BotRole, reason: string): Promise<void> {
    return this.approvalWorkflow.handleBotDisconnect(role, reason);
  }

  handleBotReconnect(role: BotRole): Promise<BotReconnectSummary> {
    return this.approvalWorkflow.handleBotReconnect(role);
  }

  // ---------- Outbound Sync, Subtask Rollup & Outbox Draining (A01, A02, A05, A11, P1-02, P1-03) ----------

  async syncAllThreads(options: { forceRescan?: boolean } = {}): Promise<void> {
    await this.approvalWorkflow.flushDisconnectAlerts();
    return this.outboundSync.syncAllThreads(options);
  }

  syncThread(
    threadId: string,
    options: { forceRescan?: boolean; extraSubtasks?: PaperclipIssue[] } = {}
  ): Promise<void> {
    return this.outboundSync.syncThread(threadId, options);
  }

  validateSubtaskForRollup(
    binding: ThreadBinding,
    child: PaperclipIssue
  ): { allowed: boolean; reason?: string; depth?: number } {
    return this.outboundSync.validateSubtaskForRollup(binding, child);
  }

  reconcileDeliveryUnknown(options?: OutboxDrainOptions): Promise<ReconcileSummary> {
    return this.outboundSync.reconcileDeliveryUnknown(options);
  }

  drainOutbox(limit = 50, options?: OutboxDrainOptions): Promise<OutboxDrainSummary> {
    return this.outboundSync.drainOutbox(limit, options);
  }

  // ---------- Startup Crash Recovery ----------

  async recoverOnStartup(): Promise<{
    staleInFlightMoved: number;
    recoveredTasks: number;
    reconcile: ReconcileSummary;
    backfilledMessages: number;
    discussDispatches: DiscussDispatchDrainSummary;
    drain: OutboxDrainSummary;
  }> {
    await this.ctx.reconcilePendingDelegatedChildIntents();
    const recoveredTasks = await this.approvalWorkflow.recoverPendingTaskCreations();
    const staleInFlightMoved = this.ctx.store.recoverStaleInFlightOnStartup(this.ctx.nowIso());
    const reconcile = await this.outboundSync.reconcileDeliveryUnknown();
    await this.inboundRouter.recoverIncompleteInboundEvents();
    const backfilledMessages = await this.inboundRouter.backfillInboundThreads();
    const discussDispatches = await this.approvalWorkflow.drainPendingDiscussDispatches();
    await this.outboundSync.syncAllThreads({ forceRescan: true });
    const drain = await this.outboundSync.drainOutbox();
    return {
      staleInFlightMoved,
      recoveredTasks,
      reconcile,
      backfilledMessages,
      discussDispatches,
      drain
    };
  }
}
