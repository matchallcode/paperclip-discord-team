export type BotRole = "paperclip" | "codex" | "antigravity" | "muse" | "claw" | "dot" | "dot2" | "grok" | "qwen";

export type TaskMode = "discuss" | "develop" | "review";
export type SourceTag = "[原文]" | "[脱敏]" | "[系统摘要]";

export interface BotConfig {
  role: BotRole;
  displayName?: string;
  applicationId: string;
  botUserId: string;
  tokenEnv: string;
  paperclipAgentId?: string;
  enabled?: boolean;
  hasMessageContentIntent?: boolean;
}

export interface HumanUserMapping {
  paperclipUserId: string;
  displayName?: string;
  personalTokenEnv?: string;
}

export interface ProjectConfig {
  companyId: string;
  projectId: string;
  repoAlias: string;
  allowedAgentIds: string[];
  defaultDeveloperAgentId: string;
  defaultReviewerAgentId: string;
  requireSharePrefix?: boolean;
  allowedShareVisibilityValues?: string[];
  maxDiscussParticipants?: number;
  separateDiscussionTasks?: boolean;
}

export interface PaperclipConnectionConfig {
  baseUrl: string;
  boardTokenEnv: string;
  publicBaseUrl?: string | null;
  allowNonLoopbackForTest?: boolean;
  deploymentMode?: "local_trusted" | "authenticated";
}

export interface DiscordConfig {
  guildId: string;
  parentChannelId: string;
  allowedHumanDiscordUserIds: string[];
  humanUserMap?: Record<string, HumanUserMapping>;
}

export interface MuseConfig {
  enabled: boolean;
  requireVerifiedReply: boolean;
  enableMuseFlag?: boolean;
  enableNativeRunnerFlag?: boolean;
}

export interface ReliabilityConfig {
  pollIntervalMs: number;
  rescanWindowSize: number;
  maxConcurrentTasks: number;
  approvalTtlSeconds: number;
  maxDiscussRounds: number;
  maxSubtaskDepth?: number;
  stateDbPath: string;
  rescanEveryNTicks?: number;
  /** Defer only idle legacy discussions between periodic full scans. */
  idleDiscussionRescan?: boolean;
  maxRetryAttempts?: number;
}

export interface AdapterConfig {
  paperclip: PaperclipConnectionConfig;
  discord: DiscordConfig;
  bots: {
    paperclip: BotConfig;
    codex: BotConfig;
    antigravity: BotConfig;
    muse?: BotConfig;
    claw?: BotConfig;
    dot?: BotConfig;
    dot2?: BotConfig;
    grok?: BotConfig;
    qwen?: BotConfig;
  };
  projects: Record<string, ProjectConfig>;
  muse: MuseConfig;
  reliability: ReliabilityConfig;
}

export interface SelfCheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
  missingEnvVars: string[];
  enabledBots: BotRole[];
  museEnabled: boolean;
}

// ---------- Paperclip v2026.1221.0 REST Contracts ----------

export interface ExecutionPolicyParticipant {
  id?: string;
  type: "agent" | "user";
  agentId?: string;
  userId?: string;
}

export interface ExecutionPolicyStage {
  id?: string;
  type: "review" | "approval";
  approvalsNeeded: number;
  participants: ExecutionPolicyParticipant[];
}

export interface ExecutionPolicy {
  mode: "normal" | "auto";
  commentRequired: boolean;
  stages: ExecutionPolicyStage[];
  maxReviewRounds: number;
}

export interface ExecutionState {
  status?: string;
  currentStageId?: string | null;
  currentStageAttemptId?: string | null;
  currentStageIndex?: number | null;
  currentStageType?: "review" | "approval" | null;
  currentParticipant?: ExecutionPolicyParticipant | null;
  returnAssignee?: {
    type: "agent" | "user";
    agentId?: string | null;
    userId?: string | null;
  } | null;
  completedStageIds?: string[];
  lastDecisionId?: string | null;
  lastDecisionOutcome?: "approved" | "changes_requested" | null;
  changesRequestedCount?: number;
  escalatedToUserId?: string | null;
}

export interface PaperclipIssueAncestor {
  id: string;
  identifier?: string;
  companyId?: string;
  projectId?: string | null;
  parentId?: string | null;
}

export interface PaperclipIssue {
  id: string;
  identifier?: string;
  companyId: string;
  projectId?: string | null;
  parentId?: string | null;
  title: string;
  description?: string | null;
  status: string;
  statusVersion?: number;
  assigneeAgentId?: string | null;
  assigneeUserId?: string | null;
  responsibleUserId?: string | null;
  createdByUserId?: string | null;
  executionPolicy?: ExecutionPolicy | null;
  executionState?: ExecutionState | null;
  ancestors?: PaperclipIssueAncestor[];
  metadata?: Record<string, unknown> | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface PaperclipComment {
  id: string;
  issueId: string;
  body: string;
  authorAgentId?: string | null;
  authorUserId?: string | null;
  authorType?: "agent" | "user" | "system" | string | null;
  onBehalfOfUserId?: string | null;
  createdByRunId?: string | null;
  derivedAuthorAgentId?: string | null;
  noSync?: boolean | null;
  internal?: boolean | null;
  kvLabels?: Record<string, string> | null;
  visibility?: string | null;
  deletedAt?: string | null;
  deletedByType?: string | null;
  deletedByAgentId?: string | null;
  deletedByUserId?: string | null;
  createdAt: string;
  updatedAt?: string;
  metadata?: Record<string, unknown> | null;
}

export interface CreateIssueInput {
  companyId: string;
  projectId: string;
  title: string;
  description: string;
  status: "backlog" | "todo";
  idempotencyKey: string;
  assigneeAgentId?: string;
  parentId?: string;
  executionPolicy?: ExecutionPolicy;
  responsibleUserId?: string;
  metadata?: Record<string, unknown>;
}

export interface CreateIssueResult {
  issue: PaperclipIssue;
  deduplicated?: boolean;
  deduplicationReason?: string;
}

export interface CreateChildIssueInput {
  title: string;
  description?: string;
  status?: "backlog" | "todo" | "in_progress";
  projectId?: string;
  assigneeAgentId?: string;
  responsibleUserId?: string;
  executionPolicy?: ExecutionPolicy;
  acceptanceCriteria?: string[];
  blockParentUntilDone?: boolean;
  idempotencyKey?: string;
  kvLabels?: Record<string, string>;
}

export interface ListCommentsOptions {
  afterCommentId?: string;
  order?: "asc" | "desc";
  limit?: number;
}

export interface PostCommentInput {
  body: string;
  idempotencyKey: string;
  afterCommentId?: string | "none";
  internal?: boolean;
  labels?: Record<string, string>;
}

export type TreeHoldMode = "pause" | "resume" | "cancel" | "restore";

export interface TreeControlRunOutcome {
  runId: string;
  issueId?: string;
  agentId?: string;
  status: "requested" | "confirmed" | "unknown" | string;
  detail?: string;
}

export interface TreeHoldResult {
  holdId: string;
  issueId: string;
  mode: TreeHoldMode;
  status: string;
  runs?: TreeControlRunOutcome[];
  requestedRuns: string[];
  confirmedStoppedRuns: string[];
  unknownRuns: string[];
  raw?: unknown;
}

export type TreeHoldReleasePolicy =
  | string
  | {
      strategy: string;
      note?: string | null;
    };

export interface ActivePauseHold {
  holdId: string;
  issueId: string;
  rootIssueId: string;
  mode: string;
  isRoot: boolean;
  reason: string | null;
  releasePolicy: TreeHoldReleasePolicy | null;
}

export interface TreeControlState {
  issueId: string;
  paused: boolean;
  activePauseHold?: ActivePauseHold | null;
  activeHoldId?: string | null;
  holdRootIssueId?: string | null;
  isRootHold?: boolean | null;
  activeHolds?: Array<{ id: string; mode: string; status?: string }>;
  executionBlocker?: {
    code?: string;
    reason?: string;
    uncertainRunIds?: string[];
  } | null;
  runnerHealth?: Record<string, { status: string; detail?: string }>;
  raw?: unknown;
}

export interface ResolvedTreeControlState extends TreeControlState {
  activePauseHold: ActivePauseHold | null;
  activeHoldId: string | null;
  holdRootIssueId: string | null;
  isRootHold: boolean | null;
}

export interface TreeHoldWakeFailure {
  issueId: string;
  error: string;
}

export interface ReleaseTreeHoldResult {
  released: boolean;
  holdId: string;
  status?: string;
  wakeRequested?: boolean;
  wokeAgents?: boolean;
  wakeFailures?: TreeHoldWakeFailure[];
  runningConfirmed?: boolean;
  blockedByUncertainRun?: boolean;
  uncertainRunIds?: string[];
  errorCode?: string;
  manualGuidance?: string;
  raw?: unknown;
}

export interface ResolvedReleaseTreeHoldResult extends ReleaseTreeHoldResult {
  released: boolean;
  holdId: string;
  wakeRequested: boolean;
  wokeAgents: boolean;
  wakeFailures: TreeHoldWakeFailure[];
  runningConfirmed: boolean;
  blockedByUncertainRun: boolean;
}

export interface HumanExecutionDecisionInput {
  issueId: string;
  status: "done" | "in_progress";
  comment: string;
  expectedExecutionStageId: string;
  expectedExecutionStageAttemptId: string;
  humanPersonalToken: string;
}

export interface MuseBindingSnapshot {
  bindingId?: string;
  agentId: string;
  companyId: string;
  status: "unconfigured" | "pending" | "ready" | "revoked" | "error" | string;
  receiverContactAt?: string | null;
  verifiedReplyAt?: string | null;
  credentialState?: "active" | "revoked" | "expired" | "missing" | string | null;
  revision?: number;
  externalStopConfirmed?: boolean;
  lastRevokedAt?: string | null;
  stopAttestedAt?: string | null;
  stopBoundary?: string | null;
  detectorCleanupAttestedAt?: string | null;
  detectorCleanupObservationSha256?: string | null;
}

export interface MuseRevokeResult {
  revoked: boolean;
  bindingId?: string;
  revision?: number;
  externalStopConfirmed: false;
  cancelledRunIds?: string[];
  revokedAt: string;
}

export interface MuseAttestStopInput {
  companyId: string;
  agentId: string;
  stopBoundary: string;
  expectedRevision: number;
  note?: string;
}

export interface MuseAttestDetectorCleanupInput {
  companyId: string;
  agentId: string;
  observationSha256: string;
  expectedRevision: number;
  note?: string;
}

export type PaperclipWakeSource = "timer" | "assignment" | "on_demand" | "automation";
export type PaperclipWakeTriggerDetail = "manual" | "ping" | "callback" | "system";

export interface WakeAgentOptions {
  source?: PaperclipWakeSource;
  triggerDetail?: PaperclipWakeTriggerDetail;
  reason?: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
  forceFreshSession?: boolean;
}

export type PaperclipRunStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "timed_out"
  | "scheduled_retry"
  | string;

export interface PaperclipHeartbeatRun {
  id: string;
  companyId?: string;
  agentId: string;
  issueId?: string | null;
  status: PaperclipRunStatus;
  invocationSource?: PaperclipWakeSource | string;
  triggerDetail?: PaperclipWakeTriggerDetail | string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: string | null;
  errorCode?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

/**
 * Explicit Paperclip v2026.1221.0 wakeup receipt separating all 5 lifecycle states:
 * requested, assigned, accepted, skipped (+ skipReason), and runningConfirmed.
 */
export interface WakeupReceipt {
  issueId: string;
  agentId: string;
  requested: boolean;
  assigned: boolean;
  accepted: boolean;
  skipped: boolean;
  skipReason: string | null;
  runningConfirmed: boolean;
  /** Backwards-compatible alias: strictly `accepted && !skipped` (false on 202 skipped). */
  woken: boolean;
  runId: string | null;
  runStatus?: PaperclipRunStatus | null;
  blockingRunId?: string | null;
  blockingAgentId?: string | null;
  httpStatus?: number;
  wakeStatus?: number;
  wakeReason?: string;
  issue?: PaperclipIssue;
}

/**
 * Backwards-compatible wakeup result interface for PaperclipApi implementations;
 * PaperclipHttpClient always returns the full strict WakeupReceipt.
 */
export interface AssignAndWakeResult {
  assigned: boolean;
  woken: boolean;
  requested?: boolean;
  accepted?: boolean;
  skipped?: boolean;
  skipReason?: string | null;
  runningConfirmed?: boolean;
  runId?: string | null;
  runStatus?: PaperclipRunStatus | null;
  issueId?: string;
  agentId?: string;
  blockingRunId?: string | null;
  blockingAgentId?: string | null;
  httpStatus?: number;
  wakeStatus?: number;
  wakeReason?: string;
  issue?: PaperclipIssue;
}

export interface PaperclipApi {
  createIssue(input: CreateIssueInput): Promise<CreateIssueResult>;
  createChildIssue?(
    parentIssueId: string,
    input: CreateChildIssueInput
  ): Promise<CreateIssueResult>;
  getIssue(issueId: string): Promise<PaperclipIssue>;
  listChildIssues?(parentIssueId: string, companyId: string): Promise<PaperclipIssue[]>;
  promoteIssue(
    issueId: string,
    expectedStatusVersion: number | undefined,
    targetStatus?: "todo" | "in_progress"
  ): Promise<PaperclipIssue>;
  listComments(issueId: string, options?: ListCommentsOptions): Promise<PaperclipComment[]>;
  postComment(issueId: string, input: PostCommentInput): Promise<PaperclipComment>;
  assignAndWake(
    issueId: string,
    agentId: string,
    options?: WakeAgentOptions
  ): Promise<AssignAndWakeResult>;
  wakeAgent?(
    issueId: string,
    agentId: string,
    options?: WakeAgentOptions
  ): Promise<WakeupReceipt>;
  getHeartbeatRun?(runId: string): Promise<PaperclipHeartbeatRun | null>;
  pauseIssueTree(issueId: string, reason?: string): Promise<TreeHoldResult>;
  getTreeControlState(issueId: string): Promise<TreeControlState>;
  releaseIssueTreeHold(
    issueId: string,
    holdId: string,
    options?: { wakeAgents?: boolean }
  ): Promise<ReleaseTreeHoldResult>;
  submitHumanExecutionDecision(input: HumanExecutionDecisionInput): Promise<PaperclipIssue>;
  getMuseBinding(companyId: string, agentId: string): Promise<MuseBindingSnapshot | null>;
  revokeMuseBinding(companyId: string, agentId: string, reason?: string): Promise<MuseRevokeResult>;
  attestMuseStop(input: MuseAttestStopInput): Promise<MuseBindingSnapshot>;
  attestMuseDetectorCleanup(input: MuseAttestDetectorCleanupInput): Promise<MuseBindingSnapshot>;
}

// ---------- Discord v10 REST & Gateway Contracts ----------

export interface DiscordUser {
  id: string;
  username: string;
  bot?: boolean;
  system?: boolean;
  discriminator?: string;
}

export interface DiscordApplication {
  id: string;
  name?: string;
  flags?: number;
}

export interface DiscordAllowedMentions {
  readonly parse: readonly [];
  readonly users?: readonly [];
  readonly roles?: readonly [];
  readonly replied_user?: false;
}

export interface DiscordButtonComponent {
  type: 2;
  style: 1 | 2 | 3 | 4 | 5;
  label: string;
  custom_id?: string;
  url?: string;
  disabled?: boolean;
}

export interface DiscordActionRowComponent {
  type: 1;
  components: DiscordButtonComponent[];
}

export interface DiscordSlashCommandOption {
  type: number;
  name: string;
  description: string;
  required?: boolean;
  choices?: Array<{ name: string; value: string }>;
}

export interface DiscordSlashCommandDefinition {
  name: "task" | "status" | "pause" | "resume" | "note";
  description: string;
  options?: DiscordSlashCommandOption[];
}

export interface DiscordAttachment {
  id: string;
  filename: string;
  size: number;
  /** Ephemeral Discord CDN URL. Never persist or log this field. */
  url: string;
}

export interface DiscordMessage {
  attachments?: DiscordAttachment[];
  editedTimestamp?: string;
  id: string;
  channelId: string;
  guildId?: string;
  content: string;
  author: DiscordUser;
  webhookId?: string | null;
  type?: number;
  timestamp: string;
  mentions?: DiscordUser[];
  mentionRoles?: string[];
  mentionEveryone?: boolean;
  /** Wire-verified in-channel bot reply target. Not a mention or an authorization. */
  verifiedReplyAuthorId?: string;
  referencedMessage?: {
    id: string;
    author?: DiscordUser | null;
  } | null;
  threadId?: string;
}

export interface DiscordInboundMessageEvent {
  receivedByBot: BotRole;
  receiverHasMessageContentIntent: boolean;
  message: DiscordMessage;
}

export interface DiscordSlashCommandInteraction {
  kind: "command";
  interactionId: string;
  interactionToken: string;
  receivedByBot: BotRole;
  guildId: string;
  channelId: string;
  userId: string;
  commandName: "task" | "status" | "pause" | "resume" | "note";
  options: Record<string, string | boolean | number | undefined>;
}

export interface DiscordComponentInteraction {
  kind: "component";
  interactionId: string;
  interactionToken: string;
  receivedByBot: BotRole;
  guildId: string;
  channelId: string;
  messageId: string;
  userId: string;
  customId: string;
}

export type DiscordInteraction = DiscordSlashCommandInteraction | DiscordComponentInteraction;

export type DiscordBotConnectionState =
  | "offline"
  | "connecting"
  | "online"
  | "disconnected"
  | "attention";

export type GatewayReadyResult =
  | { ok: true; event: "ready" | "resumed" }
  | { ok: false; reason: string; fatal: boolean; closeCode?: number | null };

export interface DiscordBotStatus {
  role: BotRole;
  enabled: boolean;
  state: DiscordBotConnectionState;
  verified: boolean;
  botUserId: string;
  applicationId: string;
  lastError?: string;
  lastTransitionAt: string;
  consecutiveFailures?: number;
  nextRetryAt?: string | null;
  lastFailureKind?: string | null;
  degraded?: boolean;
  authFailed?: boolean;
}

export interface ManagementBotHealth {
  status: DiscordBotConnectionState;
  degraded: boolean;
  authFailed: boolean;
  lastError: string | null;
  reconnectSuppressed: boolean;
  updatedAt: string | null;
}

export interface DiscordPostMessagePayload {
  content: string;
  components?: DiscordActionRowComponent[];
}

export interface DiscordPostMessageResult {
  id: string;
  channelId: string;
  authorId: string;
  content: string;
  allowedMentions: DiscordAllowedMentions;
}

export interface DiscordInteractionResponse {
  content?: string;
  ephemeral?: boolean;
  components?: DiscordActionRowComponent[];
  deferred?: boolean;
}

export interface DiscordApi {
  verifyBotIdentity(role: BotRole): Promise<{ user: DiscordUser; application: DiscordApplication }>;
  verifyAllEnabledBots(): Promise<
    Partial<Record<BotRole, { user: DiscordUser; application: DiscordApplication }>>
  >;
  registerGuildCommands(guildId: string, commands: DiscordSlashCommandDefinition[]): Promise<void>;
  createThread(
    parentChannelId: string,
    name: string,
    options?: { autoArchiveDuration?: number; startMessageId?: string }
  ): Promise<{ id: string; name: string; parentId: string }>;
  postMessage(
    role: BotRole,
    channelId: string,
    payload: DiscordPostMessagePayload
  ): Promise<DiscordPostMessageResult>;
  editMessage(
    role: BotRole,
    channelId: string,
    messageId: string,
    payload: DiscordPostMessagePayload
  ): Promise<DiscordPostMessageResult>;
  deleteMessage(role: BotRole, channelId: string, messageId: string): Promise<void>;
  listChannelMessages(
    role: BotRole,
    channelId: string,
    options?: { after?: string; before?: string; limit?: number }
  ): Promise<DiscordMessage[]>;
  respondToInteraction(
    role: BotRole,
    interactionId: string,
    interactionToken: string,
    payload: DiscordInteractionResponse
  ): Promise<void>;
  editOriginalInteractionResponse?(
    interactionToken: string,
    payload: DiscordInteractionResponse
  ): Promise<void>;
  getBotStatus(role: BotRole): DiscordBotStatus;
  getAllBotStatuses(): DiscordBotStatus[];
  setBotConnectionState(role: BotRole, state: DiscordBotConnectionState, error?: string): void;
}

// ---------- Store & Bridge State Models ----------

export type ThreadBindingStatus =
  | "pending_verification"
  | "unstarted"
  | "active"
  | "paused"
  | "awaiting_approval"
  | "completed"
  | "failed_init";

export interface ThreadBinding {
  threadId: string;
  guildId: string;
  parentChannelId: string;
  companyId: string;
  projectAlias: string;
  projectId: string;
  rootIssueId: string;
  rootIssueIdentifier: string | null;
  mode: TaskMode;
  status: ThreadBindingStatus;
  developerAgentId: string | null;
  reviewerAgentId: string | null;
  candidateBaseSha: string | null;
  candidateHeadSha: string | null;
  handoffCommentId?: string | null;
  candidateHandoffAt?: string | null;
  reviewedHeadSha?: string | null;
  reviewedDecisionId?: string | null;
  reviewedStageId?: string | null;
  reviewedStageAttemptId?: string | null;
  reviewedByAgentId?: string | null;
  reviewedEvidenceCommentId?: string | null;
  discussRound: number;
  discussParticipants: string[];
  discussRespondedInRound: string[];
  discussLastEvidenceHash: string | null;
  discussNoNewEvidenceCount: number;
  lastInboundDiscordMessageId: string | null;
  lastRestScannedDiscordMessageId?: string | null;
  activeHoldId: string | null;
  createdAt: string;
  updatedAt: string;
}

export type ThreadBindingRecord = ThreadBinding;

export interface FrozenSlashTaskIdentity {
  companyId: string;
  projectId: string;
  projectAlias: string;
  repoAlias: string;
  guildId: string;
  parentChannelId: string;
  initiatorUserId: string;
  initiatorPaperclipUserId?: string | null;
  developerAgentId?: string | null;
  reviewerAgentId?: string | null;
}

export interface SlashTaskRecoveryPayload {
  projectAlias: string;
  mode: TaskMode;
  request: string;
  userId: string;
  guildId: string;
  channelId: string;
  interactionId: string;
  baseSha?: string | null;
  headSha?: string | null;
  developerAgentId?: string | null;
  reviewerAgentId?: string | null;
  discussParticipants?: string[];
  createdIssueId?: string | null;
  createdThreadId?: string | null;
  frozenIdentity?: FrozenSlashTaskIdentity | null;
}

export type InboundEventStatus =
  | "claimed"
  | "in_progress"
  | "processing"
  | "completed"
  | "failed"
  | "ignored"
  | "needs_manual_recovery";

export interface InboundEventRecord {
  eventKey: string;
  guildId: string;
  channelId: string;
  messageId: string;
  authorDiscordUserId: string;
  content: string;
  contentComplete: boolean;
  targetKind: string;
  rootIssueId: string | null;
  threadId: string | null;
  status: InboundEventStatus;
  leaseOwner?: string | null;
  leaseExpiresAt?: string | null;
  createdIssueId?: string | null;
  createdThreadId?: string | null;
  lastError?: string | null;
  rawMentionsJson?: string | null;
  replyAuthorId?: string | null;
  interactionPayloadJson?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type InboundDeliveryStatus = "pending" | "completed" | "failed";

export interface InboundDeliveryRecord {
  eventKey: string;
  recipientKey: string;
  status: InboundDeliveryStatus;
  resultRef: string | null;
  lastError: string | null;
  attempts: number;
  updatedAt: string;
}

export interface IssueCursorRecord {
  issueId: string;
  rootIssueId: string;
  lastCommentId: string | null;
  lastCommentCreatedAt: string | null;
  lastRescanAt: string | null;
  updatedAt: string;
}

export type OutboxStatus =
  | "pending"
  | "in_flight"
  | "sent"
  | "delivery_unknown"
  | "dead_letter"
  | "retracted"
  | "scope_mismatch";

export interface OutboxDeliveryRecord {
  id: number;
  issueId: string;
  sourceIssueId?: string | null;
  commentId: string;
  threadId: string;
  revision: number;
  chunkIndex: number;
  chunkTotal: number;
  botRole: BotRole;
  sourceTag: SourceTag;
  originMarker: string;
  payloadText: string;
  status: OutboxStatus;
  attempts: number;
  nextRetryAt: string | null;
  discordMessageId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface DeliveryReceiptRecord {
  outboxId: number;
  botRole: BotRole;
  threadId: string;
  discordMessageId: string;
  deliveredAt: string;
  retractedAt: string | null;
  retractionStatus: string | null;
}

export type ApprovalAction = "approve" | "request_changes";

export interface ApprovalChallengeRecord {
  nonce: string;
  discordUserId: string;
  paperclipUserId: string;
  issueId: string;
  threadId: string;
  stageId: string;
  stageAttemptId: string;
  action: ApprovalAction;
  candidateSha: string;
  reviewedDecisionId?: string | null;
  expiresAt: string;
  consumedAt: string | null;
  consumedOutcome: string | null;
  discordMessageId?: string | null;
  createdBySync?: boolean;
  createdAt: string;
}

export interface AuditLogRecord {
  id: number;
  action: string;
  actorType: "human" | "bot" | "system";
  actorId: string;
  issueId: string | null;
  threadId: string | null;
  outcome: string;
  detailJson: string;
  createdAt: string;
}

export type DelegatedChildTaskStatus = "creating" | "active" | "terminated";

export interface DelegatedChildTaskRecord {
  rootIssueId: string;
  participantAgentId: string;
  childIssueId: string;
  companyId: string;
  projectId: string;
  mode: TaskMode;
  status: DelegatedChildTaskStatus;
  delegationKey?: string | null;
  threadId?: string | null;
  participantRole?: BotRole | null;
  createdAt: string;
  updatedAt: string;
}

export interface DelegatedChildIntentRecord {
  id: number;
  rootIssueId: string;
  participantAgentId: string;
  childIssueId: string | null;
  delegationKey: string;
  threadId: string | null;
  participantRole: BotRole | null;
  companyId: string;
  projectId: string;
  mode: TaskMode;
  status: DelegatedChildTaskStatus;
  createdAt: string;
  updatedAt: string;
}

export type DiscussRoundDispatchStatus =
  | "pending"
  | "dispatched"
  | "completed"
  | "skipped"
  | "failed";

export interface DiscussRoundDispatchRecord {
  id: number;
  threadId: string;
  rootIssueId: string;
  roundNumber: number;
  participantAgentId: string;
  status: DiscussRoundDispatchStatus;
  targetIssueId: string | null;
  wakeupRunId: string | null;
  lastError: string | null;
  attempts: number;
  createdAt: string;
  updatedAt: string;
}
