import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sanitizeAuditDetail } from "./redaction.js";
import type {
  ApprovalAction,
  ApprovalChallengeRecord,
  AuditLogRecord,
  BotRole,
  DelegatedChildIntentRecord,
  DelegatedChildTaskRecord,
  DelegatedChildTaskStatus,
  DeliveryReceiptRecord,
  DiscussRoundDispatchRecord,
  DiscussRoundDispatchStatus,
  InboundDeliveryRecord,
  InboundDeliveryStatus,
  InboundEventRecord,
  InboundEventStatus,
  IssueCursorRecord,
  OutboxDeliveryRecord,
  OutboxStatus,
  SourceTag,
  TaskMode,
  ThreadBinding,
  ThreadBindingStatus
} from "./types.js";

export type InboundEventLeaseStatus = InboundEventStatus;

export interface InboundEventLeaseRecord {
  eventKey: string;
  guildId: string;
  channelId: string;
  messageId: string;
  authorDiscordUserId: string;
  content: string;
  contentComplete: boolean;
  targetKind: string;
  receivedByBot: BotRole | null;
  leaseOwner: string | null;
  leaseExpiresAt: string | null;
  createdIssueId: string | null;
  createdThreadId: string | null;
  rootIssueId: string | null;
  threadId: string | null;
  rawMentionsJson: string | null;
  replyAuthorId: string | null;
  interactionPayloadJson: string | null;
  status: InboundEventLeaseStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AcquireInboundEventLeaseInput {
  guildId: string;
  channelId: string;
  messageId: string;
  authorId: string;
  content: string;
  hasFullContent: boolean;
  receivedByBot: BotRole;
  leaseOwner: string;
  targetKind?: string;
  threadId?: string | null;
  rootIssueId?: string | null;
  rawMentionsJson?: string | null;
  replyAuthorId?: string | null;
  interactionPayloadJson?: string | null;
  nowIso?: string;
  leaseTtlMs?: number;
  /** Replayed interactions cannot replace the persisted request. Only recovery may resume it. */
  insertOnly?: boolean;
}

export type AcquireInboundEventLeaseResult =
  | {
      outcome: "deferred_empty_content";
      eventKey: string;
      event: InboundEventLeaseRecord | null;
    }
  | {
      outcome: "already_completed";
      eventKey: string;
      event: InboundEventLeaseRecord;
    }
  | {
      outcome: "locked_by_other";
      eventKey: string;
      event: InboundEventLeaseRecord;
    }
  | {
      outcome: "acquired";
      eventKey: string;
      event: InboundEventLeaseRecord;
      isRecovery: boolean;
    };

export interface InboundEventArtifactsPatch {
  createdIssueId?: string | null;
  createdThreadId?: string | null;
  interactionPayloadJson?: string | null;
}

export interface ClaimInboundEventInput {
  guildId: string;
  channelId: string;
  messageId: string;
  authorDiscordUserId: string;
  content: string;
  contentComplete: boolean;
  targetKind: string;
  interactionPayloadJson?: string | null;
  nowIso?: string;
}

export interface ClaimInboundEventResult {
  claimed: boolean;
  isReplay: boolean;
  reason?: "content_incomplete" | "already_claimed";
  eventKey: string;
  event: InboundEventRecord | null;
}

export interface EnqueueOutboxItem {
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
}

export interface EnqueueForwardPageInput {
  issueId: string;
  threadId: string;
  rootIssueId?: string;
  items: EnqueueOutboxItem[];
  nextCursorCommentId: string | null;
  nextCursorCreatedAt: string | null;
  nowIso?: string;
}

export interface EnqueueRescanOnlyInput {
  issueId: string;
  threadId: string;
  rootIssueId?: string;
  items: EnqueueOutboxItem[];
  nowIso?: string;
}

export interface EnqueueCursorResult {
  insertedCount: number;
  insertedCommentIds: string[];
  cursor: IssueCursorRecord;
}

export interface AdvanceInboundWatermarkResult {
  advanced: boolean;
  previousMessageId: string | null;
  currentMessageId: string | null;
}

export interface RecomputeContiguousWatermarkResult extends AdvanceInboundWatermarkResult {
  blockedByMessageId: string | null;
}

export type AdvanceRestScannedWatermarkResult = RecomputeContiguousWatermarkResult;

export interface RecordVerifiedDeveloperHandoffInput {
  baseSha?: string | null;
  headSha: string;
  handoffCommentId: string | null;
  handoffCreatedAt?: string | null;
  developerAgentId?: string | null;
}

export interface ReviewedHandoffEvidenceInput {
  reviewedHeadSha: string | null;
  reviewedDecisionId?: string | null;
  reviewedStageId?: string | null;
  reviewedStageAttemptId?: string | null;
  reviewedByAgentId?: string | null;
  reviewedEvidenceCommentId?: string | null;
}

export interface RecordVerifiedDeveloperHandoffResult {
  binding: ThreadBinding | null;
  previousHeadSha: string | null;
  shaChanged: boolean;
  invalidatedChallenges: number;
}

export interface ClearReviewedHandoffStateResult {
  binding: ThreadBinding | null;
  invalidatedChallenges: number;
}

export interface RecordDelegatedChildTaskInput {
  rootIssueId: string;
  participantAgentId: string;
  childIssueId: string;
  companyId: string;
  projectId: string;
  mode: TaskMode;
  status?: DelegatedChildTaskStatus;
  delegationKey?: string | null;
  threadId?: string | null;
  participantRole?: BotRole | null;
  nowIso?: string;
}

export interface ReserveDelegatedChildIntentInput {
  rootIssueId: string;
  participantAgentId: string;
  delegationKey: string;
  companyId: string;
  projectId: string;
  mode: TaskMode;
  threadId?: string | null;
  participantRole?: BotRole | null;
  nowIso?: string;
}

export type ReserveDelegatedChildIntentResult =
  | {
      outcome: "existing_active";
      delegation: DelegatedChildTaskRecord;
    }
  | {
      outcome: "existing_creating";
      intent: DelegatedChildIntentRecord;
    }
  | {
      outcome: "reserved";
      intent: DelegatedChildIntentRecord;
    };

export interface ConfirmDelegatedChildTaskInput {
  rootIssueId: string;
  participantAgentId: string;
  delegationKey: string;
  childIssueId: string;
  companyId?: string;
  projectId?: string;
  mode?: TaskMode;
  threadId?: string | null;
  participantRole?: BotRole | null;
  nowIso?: string;
}

export interface AdvanceDiscussRoundInput {
  threadId: string;
  rootIssueId: string;
  fromRound: number;
  toRound: number;
  participants: string[];
  discussLastEvidenceHash?: string | null;
  discussNoNewEvidenceCount?: number;
  nowIso?: string;
}

export interface AdvanceDiscussRoundResult {
  advanced: boolean;
  dispatches: DiscussRoundDispatchRecord[];
}

export interface UpdateDiscussRoundDispatchPatch {
  status: DiscussRoundDispatchStatus;
  targetIssueId?: string | null;
  wakeupRunId?: string | null;
  lastError?: string | null;
  incrementAttempts?: boolean;
  nowIso?: string;
}

export interface ApprovalChallengeDetailRecord extends ApprovalChallengeRecord {
  discordMessageId: string | null;
  createdBySync: boolean;
}

export type ConsumeChallengeFailureReason =
  | "not_found"
  | "already_consumed"
  | "expired"
  | "user_mismatch"
  | "issue_mismatch"
  | "stage_mismatch"
  | "attempt_mismatch"
  | "sha_mismatch"
  | "decision_mismatch";

export type ConsumeChallengeResult =
  | { ok: true; challenge: ApprovalChallengeDetailRecord }
  | { ok: false; reason: ConsumeChallengeFailureReason; challenge?: ApprovalChallengeDetailRecord };

const DEFAULT_INBOUND_LEASE_TTL_MS = 30_000;

export function makeInboundEventKey(guildId: string, channelId: string, messageId: string): string {
  return `${guildId}:${channelId}:${messageId}`;
}

export function compareDiscordSnowflakes(a: string, b: string): number {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) {
    const diff = BigInt(a) - BigInt(b);
    return diff < 0n ? -1 : diff > 0n ? 1 : 0;
  }
  if (aNumeric !== bNumeric) {
    return aNumeric ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export class StateStore {
  private readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.initSchema();
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS thread_bindings (
        thread_id TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        parent_channel_id TEXT NOT NULL,
        company_id TEXT NOT NULL,
        project_alias TEXT NOT NULL,
        project_id TEXT NOT NULL,
        root_issue_id TEXT NOT NULL UNIQUE,
        root_issue_identifier TEXT,
        mode TEXT NOT NULL,
        status TEXT NOT NULL,
        developer_agent_id TEXT,
        reviewer_agent_id TEXT,
        candidate_base_sha TEXT,
        candidate_head_sha TEXT,
        handoff_comment_id TEXT,
        candidate_handoff_at TEXT,
        reviewed_head_sha TEXT,
        reviewed_decision_id TEXT,
        reviewed_stage_id TEXT,
        reviewed_stage_attempt_id TEXT,
        reviewed_by_agent_id TEXT,
        reviewed_evidence_comment_id TEXT,
        discuss_round INTEGER NOT NULL DEFAULT 0,
        discuss_participants_json TEXT NOT NULL DEFAULT '[]',
        discuss_responded_in_round_json TEXT NOT NULL DEFAULT '[]',
        discuss_last_evidence_hash TEXT,
        discuss_no_new_evidence_count INTEGER NOT NULL DEFAULT 0,
        last_inbound_discord_message_id TEXT,
        last_rest_scanned_discord_message_id TEXT,
        active_hold_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inbound_events (
        event_key TEXT PRIMARY KEY,
        guild_id TEXT NOT NULL,
        channel_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        author_discord_user_id TEXT NOT NULL,
        content TEXT NOT NULL,
        content_complete INTEGER NOT NULL,
        target_kind TEXT NOT NULL,
        received_by_bot TEXT,
        lease_owner TEXT,
        lease_expires_at TEXT,
        created_issue_id TEXT,
        created_thread_id TEXT,
        root_issue_id TEXT,
        thread_id TEXT,
        raw_mentions_json TEXT,
        reply_author_id TEXT,
        interaction_payload_json TEXT,
        status TEXT NOT NULL,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(guild_id, channel_id, message_id)
      );

      CREATE TABLE IF NOT EXISTS inbound_deliveries (
        event_key TEXT NOT NULL,
        recipient_key TEXT NOT NULL,
        status TEXT NOT NULL,
        result_ref TEXT,
        last_error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (event_key, recipient_key),
        FOREIGN KEY (event_key) REFERENCES inbound_events(event_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS issue_cursors (
        issue_id TEXT PRIMARY KEY,
        root_issue_id TEXT NOT NULL,
        last_comment_id TEXT,
        last_comment_created_at TEXT,
        last_rescan_at TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_deliveries (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        issue_id TEXT NOT NULL,
        source_issue_id TEXT,
        comment_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        chunk_index INTEGER NOT NULL,
        chunk_total INTEGER NOT NULL,
        bot_role TEXT NOT NULL,
        source_tag TEXT NOT NULL,
        origin_marker TEXT NOT NULL,
        payload_text TEXT NOT NULL,
        status TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at TEXT,
        discord_message_id TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(issue_id, comment_id, thread_id, revision, chunk_index)
      );

      CREATE INDEX IF NOT EXISTS idx_outbox_status_retry
        ON outbox_deliveries(status, next_retry_at, id);

      CREATE INDEX IF NOT EXISTS idx_outbox_thread_comment
        ON outbox_deliveries(issue_id, comment_id);

      CREATE TABLE IF NOT EXISTS delivery_receipts (
        outbox_id INTEGER PRIMARY KEY,
        bot_role TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        discord_message_id TEXT NOT NULL,
        delivered_at TEXT NOT NULL,
        retracted_at TEXT,
        retraction_status TEXT,
        FOREIGN KEY (outbox_id) REFERENCES outbox_deliveries(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS approval_challenges (
        nonce TEXT PRIMARY KEY,
        discord_user_id TEXT NOT NULL,
        paperclip_user_id TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        stage_id TEXT NOT NULL,
        stage_attempt_id TEXT NOT NULL,
        action TEXT NOT NULL,
        candidate_sha TEXT NOT NULL,
        reviewed_decision_id TEXT,
        expires_at TEXT NOT NULL,
        consumed_at TEXT,
        consumed_outcome TEXT,
        discord_message_id TEXT,
        created_by_sync INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_approval_issue
        ON approval_challenges(issue_id, consumed_at);

      CREATE TABLE IF NOT EXISTS audit_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        action TEXT NOT NULL,
        actor_type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        issue_id TEXT,
        thread_id TEXT,
        outcome TEXT NOT NULL,
        detail_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS delegated_child_tasks (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        root_issue_id TEXT NOT NULL,
        participant_agent_id TEXT NOT NULL,
        child_issue_id TEXT,
        delegation_key TEXT,
        thread_id TEXT,
        participant_role TEXT,
        company_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        mode TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS discuss_round_dispatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        root_issue_id TEXT NOT NULL,
        round_number INTEGER NOT NULL,
        participant_agent_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        target_issue_id TEXT,
        wakeup_run_id TEXT,
        last_error TEXT,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (thread_id, round_number, participant_agent_id)
      );
    `);

    // Idempotent in-place column upgrades for pre-existing SQLite files
    this.ensureColumns("thread_bindings", [
      { name: "developer_agent_id", definition: "TEXT" },
      { name: "reviewer_agent_id", definition: "TEXT" },
      { name: "handoff_comment_id", definition: "TEXT" },
      { name: "candidate_handoff_at", definition: "TEXT" },
      { name: "reviewed_head_sha", definition: "TEXT" },
      { name: "reviewed_decision_id", definition: "TEXT" },
      { name: "reviewed_stage_id", definition: "TEXT" },
      { name: "reviewed_stage_attempt_id", definition: "TEXT" },
      { name: "reviewed_by_agent_id", definition: "TEXT" },
      { name: "reviewed_evidence_comment_id", definition: "TEXT" },
      { name: "last_rest_scanned_discord_message_id", definition: "TEXT" }
    ]);
    this.ensureColumns("inbound_events", [
      { name: "received_by_bot", definition: "TEXT" },
      { name: "lease_owner", definition: "TEXT" },
      { name: "lease_expires_at", definition: "TEXT" },
      { name: "created_issue_id", definition: "TEXT" },
      { name: "created_thread_id", definition: "TEXT" },
      { name: "last_error", definition: "TEXT" },
      { name: "raw_mentions_json", definition: "TEXT" },
      { name: "reply_author_id", definition: "TEXT" },
      { name: "interaction_payload_json", definition: "TEXT" }
    ]);
    this.ensureColumns("outbox_deliveries", [
      { name: "source_issue_id", definition: "TEXT" }
    ]);
    this.ensureColumns("approval_challenges", [
      { name: "discord_message_id", definition: "TEXT" },
      { name: "created_by_sync", definition: "INTEGER NOT NULL DEFAULT 0" },
      { name: "reviewed_decision_id", definition: "TEXT" }
    ]);
    this.migrateDelegatedChildTasksSchema();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_inbound_events_status_lease
        ON inbound_events(status, lease_expires_at);

      CREATE INDEX IF NOT EXISTS idx_inbound_events_thread_kind_status
        ON inbound_events(thread_id, target_kind, status);

      CREATE INDEX IF NOT EXISTS idx_approval_stage_dedupe
        ON approval_challenges(issue_id, stage_id, stage_attempt_id, candidate_sha, consumed_at);

      CREATE UNIQUE INDEX IF NOT EXISTS idx_delegated_child_tasks_unique_child
        ON delegated_child_tasks(root_issue_id, participant_agent_id, child_issue_id)
        WHERE child_issue_id IS NOT NULL;

      CREATE UNIQUE INDEX IF NOT EXISTS idx_delegated_child_tasks_delegation_key
        ON delegated_child_tasks(delegation_key)
        WHERE delegation_key IS NOT NULL AND status IN ('creating', 'active');

      CREATE UNIQUE INDEX IF NOT EXISTS idx_delegated_child_tasks_single_creating
        ON delegated_child_tasks(root_issue_id, participant_agent_id)
        WHERE status = 'creating';

      CREATE INDEX IF NOT EXISTS idx_delegated_child_tasks_active
        ON delegated_child_tasks(root_issue_id, participant_agent_id, status);

      CREATE INDEX IF NOT EXISTS idx_discuss_round_dispatches_status
        ON discuss_round_dispatches(status, thread_id, round_number, id);
    `);
  }

  private ensureColumns(
    tableName:
      | "thread_bindings"
      | "inbound_events"
      | "outbox_deliveries"
      | "approval_challenges"
      | "delegated_child_tasks",
    columns: ReadonlyArray<{ name: string; definition: string }>
  ): void {
    const existingRows = this.db
      .prepare(`PRAGMA table_info(${tableName})`)
      .all() as Array<Record<string, unknown>>;
    const existingNames = new Set(existingRows.map((row) => String(row.name)));
    for (const col of columns) {
      if (!existingNames.has(col.name)) {
        this.db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${col.name} ${col.definition}`);
      }
    }
  }

  /**
   * R4-06: Safely upgrades legacy `delegated_child_tasks` tables (which enforced
   * `child_issue_id TEXT NOT NULL` as part of a composite PRIMARY KEY) into the
   * nullable `child_issue_id` + `delegation_key` schema while preserving all existing rows.
   */
  private migrateDelegatedChildTasksSchema(): void {
    const columns = this.db
      .prepare("PRAGMA table_info(delegated_child_tasks)")
      .all() as Array<Record<string, unknown>>;
    const byName = new Map(columns.map((row) => [String(row.name), row]));
    const childCol = byName.get("child_issue_id");
    const hasAutoId = byName.has("id");
    const childAllowsNull = childCol !== undefined && Number(childCol.notnull ?? 1) === 0;

    if (hasAutoId && childAllowsNull) {
      this.ensureColumns("delegated_child_tasks", [
        { name: "delegation_key", definition: "TEXT" },
        { name: "thread_id", definition: "TEXT" },
        { name: "participant_role", definition: "TEXT" }
      ]);
      return;
    }

    const selectDelegationKey = byName.has("delegation_key") ? "delegation_key" : "NULL";
    const selectThreadId = byName.has("thread_id") ? "thread_id" : "NULL";
    const selectParticipantRole = byName.has("participant_role") ? "participant_role" : "NULL";

    this.runInTransaction(() => {
      this.db.exec(`
        DROP TABLE IF EXISTS delegated_child_tasks_migrated;
        CREATE TABLE delegated_child_tasks_migrated (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          root_issue_id TEXT NOT NULL,
          participant_agent_id TEXT NOT NULL,
          child_issue_id TEXT,
          delegation_key TEXT,
          thread_id TEXT,
          participant_role TEXT,
          company_id TEXT NOT NULL,
          project_id TEXT NOT NULL,
          mode TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        INSERT INTO delegated_child_tasks_migrated (
          root_issue_id, participant_agent_id, child_issue_id,
          delegation_key, thread_id, participant_role,
          company_id, project_id, mode, status, created_at, updated_at
        )
        SELECT
          root_issue_id, participant_agent_id, child_issue_id,
          ${selectDelegationKey}, ${selectThreadId}, ${selectParticipantRole},
          company_id, project_id, mode, status, created_at, updated_at
        FROM delegated_child_tasks;
        DROP TABLE delegated_child_tasks;
        ALTER TABLE delegated_child_tasks_migrated RENAME TO delegated_child_tasks;
      `);
    });
  }

  runInTransaction<T>(fn: () => T): T {
    if (this.txDepth === 0) {
      this.db.exec("BEGIN IMMEDIATE");
    } else {
      this.db.exec(`SAVEPOINT sp_${this.txDepth}`);
    }
    this.txDepth += 1;
    try {
      const result = fn();
      this.txDepth -= 1;
      if (this.txDepth === 0) {
        this.db.exec("COMMIT");
      } else {
        this.db.exec(`RELEASE SAVEPOINT sp_${this.txDepth}`);
      }
      return result;
    } catch (err) {
      this.txDepth -= 1;
      try {
        if (this.txDepth === 0) {
          this.db.exec("ROLLBACK");
        } else {
          this.db.exec(`ROLLBACK TO SAVEPOINT sp_${this.txDepth}`);
          this.db.exec(`RELEASE SAVEPOINT sp_${this.txDepth}`);
        }
      } catch {
        // Ignore rollback failure on already-aborted tx
      }
      throw err;
    }
  }

  // ---------- Thread Bindings ----------

  upsertThreadBinding(input: {
    threadId: string;
    guildId: string;
    parentChannelId: string;
    companyId: string;
    projectAlias: string;
    projectId: string;
    rootIssueId: string;
    rootIssueIdentifier?: string | null;
    mode: TaskMode;
    status: ThreadBindingStatus;
    developerAgentId?: string | null;
    reviewerAgentId?: string | null;
    candidateBaseSha?: string | null;
    candidateHeadSha?: string | null;
    handoffCommentId?: string | null;
    candidateHandoffAt?: string | null;
    reviewedHeadSha?: string | null;
    reviewedDecisionId?: string | null;
    reviewedStageId?: string | null;
    reviewedStageAttemptId?: string | null;
    reviewedByAgentId?: string | null;
    reviewedEvidenceCommentId?: string | null;
    discussRound?: number;
    discussParticipants?: string[];
    discussRespondedInRound?: string[];
    discussLastEvidenceHash?: string | null;
    discussNoNewEvidenceCount?: number;
    lastInboundDiscordMessageId?: string | null;
    lastRestScannedDiscordMessageId?: string | null;
    activeHoldId?: string | null;
    nowIso?: string;
  }): ThreadBinding {
    const now = input.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const existing = this.getThreadBindingByThreadId(input.threadId);
      const createdAt = existing?.createdAt ?? now;
      this.db
        .prepare(
          `INSERT INTO thread_bindings (
            thread_id, guild_id, parent_channel_id, company_id, project_alias, project_id,
            root_issue_id, root_issue_identifier, mode, status,
            developer_agent_id, reviewer_agent_id, candidate_base_sha, candidate_head_sha,
            handoff_comment_id, candidate_handoff_at,
            reviewed_head_sha, reviewed_decision_id, reviewed_stage_id,
            reviewed_stage_attempt_id, reviewed_by_agent_id, reviewed_evidence_comment_id,
            discuss_round, discuss_participants_json, discuss_responded_in_round_json,
            discuss_last_evidence_hash, discuss_no_new_evidence_count,
            last_inbound_discord_message_id, last_rest_scanned_discord_message_id,
            active_hold_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(thread_id) DO UPDATE SET
            root_issue_identifier = excluded.root_issue_identifier,
            mode = excluded.mode,
            status = excluded.status,
            developer_agent_id = excluded.developer_agent_id,
            reviewer_agent_id = excluded.reviewer_agent_id,
            candidate_base_sha = excluded.candidate_base_sha,
            candidate_head_sha = excluded.candidate_head_sha,
            handoff_comment_id = excluded.handoff_comment_id,
            candidate_handoff_at = excluded.candidate_handoff_at,
            reviewed_head_sha = excluded.reviewed_head_sha,
            reviewed_decision_id = excluded.reviewed_decision_id,
            reviewed_stage_id = excluded.reviewed_stage_id,
            reviewed_stage_attempt_id = excluded.reviewed_stage_attempt_id,
            reviewed_by_agent_id = excluded.reviewed_by_agent_id,
            reviewed_evidence_comment_id = excluded.reviewed_evidence_comment_id,
            discuss_round = excluded.discuss_round,
            discuss_participants_json = excluded.discuss_participants_json,
            discuss_responded_in_round_json = excluded.discuss_responded_in_round_json,
            discuss_last_evidence_hash = excluded.discuss_last_evidence_hash,
            discuss_no_new_evidence_count = excluded.discuss_no_new_evidence_count,
            last_inbound_discord_message_id = excluded.last_inbound_discord_message_id,
            last_rest_scanned_discord_message_id = excluded.last_rest_scanned_discord_message_id,
            active_hold_id = excluded.active_hold_id,
            updated_at = excluded.updated_at`
        )
        .run(
          input.threadId,
          input.guildId,
          input.parentChannelId,
          input.companyId,
          input.projectAlias,
          input.projectId,
          input.rootIssueId,
          input.rootIssueIdentifier ?? existing?.rootIssueIdentifier ?? null,
          input.mode,
          input.status,
          input.developerAgentId !== undefined
            ? input.developerAgentId
            : (existing?.developerAgentId ?? null),
          input.reviewerAgentId !== undefined
            ? input.reviewerAgentId
            : (existing?.reviewerAgentId ?? null),
          input.candidateBaseSha !== undefined
            ? input.candidateBaseSha
            : (existing?.candidateBaseSha ?? null),
          input.candidateHeadSha !== undefined
            ? input.candidateHeadSha
            : (existing?.candidateHeadSha ?? null),
          input.handoffCommentId !== undefined
            ? input.handoffCommentId
            : (existing?.handoffCommentId ?? null),
          input.candidateHandoffAt !== undefined
            ? input.candidateHandoffAt
            : (existing?.candidateHandoffAt ?? null),
          input.reviewedHeadSha !== undefined
            ? input.reviewedHeadSha
            : (existing?.reviewedHeadSha ?? null),
          input.reviewedDecisionId !== undefined
            ? input.reviewedDecisionId
            : (existing?.reviewedDecisionId ?? null),
          input.reviewedStageId !== undefined
            ? input.reviewedStageId
            : (existing?.reviewedStageId ?? null),
          input.reviewedStageAttemptId !== undefined
            ? input.reviewedStageAttemptId
            : (existing?.reviewedStageAttemptId ?? null),
          input.reviewedByAgentId !== undefined
            ? input.reviewedByAgentId
            : (existing?.reviewedByAgentId ?? null),
          input.reviewedEvidenceCommentId !== undefined
            ? input.reviewedEvidenceCommentId
            : (existing?.reviewedEvidenceCommentId ?? null),
          input.discussRound ?? existing?.discussRound ?? 0,
          JSON.stringify(input.discussParticipants ?? existing?.discussParticipants ?? []),
          JSON.stringify(input.discussRespondedInRound ?? existing?.discussRespondedInRound ?? []),
          input.discussLastEvidenceHash ?? existing?.discussLastEvidenceHash ?? null,
          input.discussNoNewEvidenceCount ?? existing?.discussNoNewEvidenceCount ?? 0,
          input.lastInboundDiscordMessageId ?? existing?.lastInboundDiscordMessageId ?? null,
          input.lastRestScannedDiscordMessageId !== undefined
            ? input.lastRestScannedDiscordMessageId
            : (existing?.lastRestScannedDiscordMessageId ?? null),
          input.activeHoldId !== undefined ? input.activeHoldId : (existing?.activeHoldId ?? null),
          createdAt,
          now
        );
      return this.getThreadBindingByThreadId(input.threadId)!;
    });
  }

  getThreadBindingByThreadId(threadId: string): ThreadBinding | null {
    const row = this.db
      .prepare("SELECT * FROM thread_bindings WHERE thread_id = ?")
      .get(threadId) as Record<string, unknown> | undefined;
    return row ? mapThreadBindingRow(row) : null;
  }

  getThreadBindingByRootIssueId(rootIssueId: string): ThreadBinding | null {
    const row = this.db
      .prepare("SELECT * FROM thread_bindings WHERE root_issue_id = ?")
      .get(rootIssueId) as Record<string, unknown> | undefined;
    return row ? mapThreadBindingRow(row) : null;
  }

  /** Use existing per-issue watermarks. One query, no retained timer or per-thread cache. */
  listPollBindings(nowIso: string): ThreadBinding[] {
    const now = Date.parse(nowIso);
    if (!Number.isFinite(now)) return this.listThreadBindings();
    const hourAgo = new Date(now - 3600000).toISOString();
    const cutoff = new Date(now - 30000).toISOString();
    const rows = this.db.prepare(`
      SELECT b.* FROM thread_bindings b
      WHERE b.mode <> 'discuss'
        -- Auto-stopped legacy discussions also use awaiting_approval.
        -- Never slow down open challenges or a development handoff.
        OR (b.status <> 'active' AND NOT (
          b.status = 'awaiting_approval' AND b.discuss_round >= 2
          AND b.discuss_last_evidence_hash IS NOT NULL
          AND b.developer_agent_id IS NULL AND b.reviewer_agent_id IS NULL
          AND b.candidate_base_sha IS NULL AND b.handoff_comment_id IS NULL
          AND json_array_length(b.discuss_participants_json) > 0
          AND json_array_length(b.discuss_responded_in_round_json) = json_array_length(b.discuss_participants_json)
        ))
        OR b.active_hold_id IS NOT NULL OR b.candidate_head_sha IS NOT NULL
        OR b.updated_at >= ? OR b.created_at >= ?
        OR b.root_issue_id NOT IN (
          SELECT issue_id FROM issue_cursors WHERE issue_id IS NOT NULL AND last_rescan_at > ? AND last_rescan_at <= ?
        )
        OR b.root_issue_id IN (
          SELECT root_issue_id FROM issue_cursors WHERE last_comment_created_at >= ?
        )
        OR b.thread_id IN (SELECT thread_id FROM discuss_round_dispatches WHERE status IN ('failed','pending','dispatched'))
        OR b.thread_id IN (SELECT thread_id FROM approval_challenges WHERE consumed_at IS NULL)
        OR b.thread_id IN (SELECT thread_id FROM outbox_deliveries WHERE status IN ('pending','delivery_unknown','in_flight'))
        OR b.thread_id IN (SELECT channel_id FROM inbound_events WHERE status IN ('claimed','in_progress','processing','failed','needs_manual_recovery'))
      ORDER BY b.created_at ASC`).all(hourAgo, hourAgo, cutoff, nowIso, hourAgo) as Record<string, unknown>[];
    return rows.map(mapThreadBindingRow);
  }

  listThreadBindings(): ThreadBinding[] {
    const rows = this.db
      .prepare("SELECT * FROM thread_bindings ORDER BY created_at ASC")
      .all() as Record<string, unknown>[];
    return rows.map(mapThreadBindingRow);
  }

  updateThreadBindingState(
    threadId: string,
    patch: Partial<{
      rootIssueIdentifier: string | null;
      status: ThreadBindingStatus;
      developerAgentId: string | null;
      reviewerAgentId: string | null;
      candidateBaseSha: string | null;
      candidateHeadSha: string | null;
      handoffCommentId: string | null;
      candidateHandoffAt: string | null;
      reviewedHeadSha: string | null;
      reviewedDecisionId: string | null;
      reviewedStageId: string | null;
      reviewedStageAttemptId: string | null;
      reviewedByAgentId: string | null;
      reviewedEvidenceCommentId: string | null;
      discussRound: number;
      discussParticipants: string[];
      discussRespondedInRound: string[];
      discussLastEvidenceHash: string | null;
      discussNoNewEvidenceCount: number;
      lastInboundDiscordMessageId: string | null;
      lastRestScannedDiscordMessageId: string | null;
      activeHoldId: string | null;
    }>,
    nowIso = new Date().toISOString()
  ): ThreadBinding | null {
    return this.runInTransaction(() => {
      const existing = this.getThreadBindingByThreadId(threadId);
      if (!existing) return null;
      const headShaChanged =
        patch.candidateHeadSha !== undefined &&
        patch.candidateHeadSha !== existing.candidateHeadSha;
      const keepReviewField = (
        patched: string | null | undefined,
        current: string | null | undefined
      ): string | null => (patched !== undefined ? patched : headShaChanged ? null : (current ?? null));
      return this.upsertThreadBinding({
        threadId: existing.threadId,
        guildId: existing.guildId,
        parentChannelId: existing.parentChannelId,
        companyId: existing.companyId,
        projectAlias: existing.projectAlias,
        projectId: existing.projectId,
        rootIssueId: existing.rootIssueId,
        rootIssueIdentifier:
          patch.rootIssueIdentifier !== undefined
            ? patch.rootIssueIdentifier
            : existing.rootIssueIdentifier,
        mode: existing.mode,
        status: patch.status ?? existing.status,
        developerAgentId:
          patch.developerAgentId !== undefined ? patch.developerAgentId : existing.developerAgentId,
        reviewerAgentId:
          patch.reviewerAgentId !== undefined ? patch.reviewerAgentId : existing.reviewerAgentId,
        candidateBaseSha:
          patch.candidateBaseSha !== undefined ? patch.candidateBaseSha : existing.candidateBaseSha,
        candidateHeadSha:
          patch.candidateHeadSha !== undefined ? patch.candidateHeadSha : existing.candidateHeadSha,
        handoffCommentId:
          patch.handoffCommentId !== undefined
            ? patch.handoffCommentId
            : (existing.handoffCommentId ?? null),
        candidateHandoffAt: keepReviewField(patch.candidateHandoffAt, existing.candidateHandoffAt),
        reviewedHeadSha: keepReviewField(patch.reviewedHeadSha, existing.reviewedHeadSha),
        reviewedDecisionId: keepReviewField(patch.reviewedDecisionId, existing.reviewedDecisionId),
        reviewedStageId: keepReviewField(patch.reviewedStageId, existing.reviewedStageId),
        reviewedStageAttemptId: keepReviewField(
          patch.reviewedStageAttemptId,
          existing.reviewedStageAttemptId
        ),
        reviewedByAgentId: keepReviewField(patch.reviewedByAgentId, existing.reviewedByAgentId),
        reviewedEvidenceCommentId: keepReviewField(
          patch.reviewedEvidenceCommentId,
          existing.reviewedEvidenceCommentId
        ),
        discussRound: patch.discussRound ?? existing.discussRound,
        discussParticipants: patch.discussParticipants ?? existing.discussParticipants,
        discussRespondedInRound: patch.discussRespondedInRound ?? existing.discussRespondedInRound,
        discussLastEvidenceHash:
          patch.discussLastEvidenceHash !== undefined
            ? patch.discussLastEvidenceHash
            : existing.discussLastEvidenceHash,
        discussNoNewEvidenceCount:
          patch.discussNoNewEvidenceCount ?? existing.discussNoNewEvidenceCount,
        lastInboundDiscordMessageId:
          patch.lastInboundDiscordMessageId !== undefined
            ? patch.lastInboundDiscordMessageId
            : existing.lastInboundDiscordMessageId,
        lastRestScannedDiscordMessageId:
          patch.lastRestScannedDiscordMessageId !== undefined
            ? patch.lastRestScannedDiscordMessageId
            : (existing.lastRestScannedDiscordMessageId ?? null),
        activeHoldId: patch.activeHoldId !== undefined ? patch.activeHoldId : existing.activeHoldId,
        nowIso
      });
    });
  }

  /**
   * R4-01: Atomically persists (or clears when `reviewedHeadSha === null`) formal reviewer
   * approval provenance on `thread_bindings`. Clearing `reviewedHeadSha` unconditionally clears
   * all bound decision/stage/reviewer/comment evidence columns so stale provenance cannot linger.
   */
  recordReviewedHandoff(
    threadId: string,
    evidence: ReviewedHandoffEvidenceInput,
    nowIso = new Date().toISOString()
  ): ThreadBinding | null {
    return this.runInTransaction(() => {
      const existing = this.getThreadBindingByThreadId(threadId);
      if (!existing) return null;
      const clearing = evidence.reviewedHeadSha === null;
      this.db
        .prepare(
          `UPDATE thread_bindings
           SET reviewed_head_sha = ?,
               reviewed_decision_id = ?,
               reviewed_stage_id = ?,
               reviewed_stage_attempt_id = ?,
               reviewed_by_agent_id = ?,
               reviewed_evidence_comment_id = ?,
               updated_at = ?
           WHERE thread_id = ?`
        )
        .run(
          clearing ? null : evidence.reviewedHeadSha,
          clearing ? null : (evidence.reviewedDecisionId ?? null),
          clearing ? null : (evidence.reviewedStageId ?? null),
          clearing ? null : (evidence.reviewedStageAttemptId ?? null),
          clearing ? null : (evidence.reviewedByAgentId ?? null),
          clearing ? null : (evidence.reviewedEvidenceCommentId ?? null),
          nowIso,
          threadId
        );
      return this.getThreadBindingByThreadId(threadId);
    });
  }

  /**
   * R2-01 / R4-01: Backward-compatible wrapper around `recordReviewedHandoff` that records
   * (or clears) reviewer-verified head SHA, stage attempt ID, and optional formal provenance.
   */
  updateReviewedHeadSha(
    threadId: string,
    reviewedHeadSha: string | null,
    reviewedStageAttemptId: string | null,
    nowIso = new Date().toISOString(),
    provenance?: Omit<ReviewedHandoffEvidenceInput, "reviewedHeadSha" | "reviewedStageAttemptId">
  ): ThreadBinding | null {
    return this.recordReviewedHandoff(
      threadId,
      {
        reviewedHeadSha,
        reviewedStageAttemptId,
        reviewedDecisionId: provenance?.reviewedDecisionId ?? null,
        reviewedStageId: provenance?.reviewedStageId ?? null,
        reviewedByAgentId: provenance?.reviewedByAgentId ?? null,
        reviewedEvidenceCommentId: provenance?.reviewedEvidenceCommentId ?? null
      },
      nowIso
    );
  }

  /**
   * R2-01 / R4-01: Atomically records a verified developer handoff SHA on the root thread binding.
   * When `headSha` changes, ALWAYS clears all review provenance (`reviewed_head_sha`,
   * `reviewed_decision_id`, `reviewed_stage_id`, `reviewed_stage_attempt_id`,
   * `reviewed_by_agent_id`, `reviewed_evidence_comment_id`) and invalidates all open approval
   * challenges for the root issue.
   */
  recordVerifiedDeveloperHandoff(
    threadId: string,
    input: RecordVerifiedDeveloperHandoffInput,
    nowIso = new Date().toISOString()
  ): RecordVerifiedDeveloperHandoffResult {
    return this.runInTransaction(() => {
      const existing = this.getThreadBindingByThreadId(threadId);
      if (!existing) {
        return {
          binding: null,
          previousHeadSha: null,
          shaChanged: false,
          invalidatedChallenges: 0
        };
      }

      const previousHeadSha = existing.candidateHeadSha;
      const shaChanged = previousHeadSha !== input.headSha;
      const nextBaseSha =
        input.baseSha !== undefined ? input.baseSha : existing.candidateBaseSha;
      const nextDeveloperAgentId =
        input.developerAgentId !== undefined ? input.developerAgentId : existing.developerAgentId;
      const nextHandoffCommentId = shaChanged
        ? input.handoffCommentId
        : (input.handoffCommentId ?? existing.handoffCommentId ?? null);
      const nextCandidateHandoffAt = shaChanged
        ? (input.handoffCreatedAt ?? null)
        : (input.handoffCreatedAt ?? existing.candidateHandoffAt ?? null);
      const nextReviewedHeadSha = shaChanged ? null : (existing.reviewedHeadSha ?? null);
      const nextReviewedDecisionId = shaChanged ? null : (existing.reviewedDecisionId ?? null);
      const nextReviewedStageId = shaChanged ? null : (existing.reviewedStageId ?? null);
      const nextReviewedStageAttemptId = shaChanged
        ? null
        : (existing.reviewedStageAttemptId ?? null);
      const nextReviewedByAgentId = shaChanged ? null : (existing.reviewedByAgentId ?? null);
      const nextReviewedEvidenceCommentId = shaChanged
        ? null
        : (existing.reviewedEvidenceCommentId ?? null);

      this.db
        .prepare(
          `UPDATE thread_bindings
           SET developer_agent_id = ?,
               candidate_base_sha = ?,
               candidate_head_sha = ?,
               handoff_comment_id = ?,
               candidate_handoff_at = ?,
               reviewed_head_sha = ?,
               reviewed_decision_id = ?,
               reviewed_stage_id = ?,
               reviewed_stage_attempt_id = ?,
               reviewed_by_agent_id = ?,
               reviewed_evidence_comment_id = ?,
               updated_at = ?
           WHERE thread_id = ?`
        )
        .run(
          nextDeveloperAgentId,
          nextBaseSha,
          input.headSha,
          nextHandoffCommentId,
          nextCandidateHandoffAt,
          nextReviewedHeadSha,
          nextReviewedDecisionId,
          nextReviewedStageId,
          nextReviewedStageAttemptId,
          nextReviewedByAgentId,
          nextReviewedEvidenceCommentId,
          nowIso,
          threadId
        );

      const invalidatedChallenges = shaChanged
        ? this.invalidateChallengesForIssue(existing.rootIssueId, "candidate_sha_changed", nowIso)
        : 0;

      return {
        binding: this.getThreadBindingByThreadId(threadId),
        previousHeadSha,
        shaChanged,
        invalidatedChallenges
      };
    });
  }

  /**
   * R3-02 / R4-01: Atomically clears candidate handoff and all formal reviewer provenance on
   * `thread_bindings` and marks all open `approval_challenges` for `binding.rootIssueId`
   * invalidated within a single BEGIN IMMEDIATE transaction.
   */
  clearReviewedHandoffState(
    threadId: string,
    reason: string,
    nowIso = new Date().toISOString()
  ): ClearReviewedHandoffStateResult {
    return this.runInTransaction(() => {
      const existing = this.getThreadBindingByThreadId(threadId);
      if (!existing) {
        return {
          binding: null,
          invalidatedChallenges: 0
        };
      }

      this.db
        .prepare(
          `UPDATE thread_bindings
           SET candidate_base_sha = NULL,
               candidate_head_sha = NULL,
               handoff_comment_id = NULL,
               candidate_handoff_at = NULL,
               reviewed_head_sha = NULL,
               reviewed_decision_id = NULL,
               reviewed_stage_id = NULL,
               reviewed_stage_attempt_id = NULL,
               reviewed_by_agent_id = NULL,
               reviewed_evidence_comment_id = NULL,
               updated_at = ?
           WHERE thread_id = ?`
        )
        .run(nowIso, threadId);

      const invalidatedChallenges = this.invalidateChallengesForIssue(
        existing.rootIssueId,
        reason,
        nowIso
      );

      return {
        binding: this.getThreadBindingByThreadId(threadId),
        invalidatedChallenges
      };
    });
  }

  /**
   * R2-02: Returns the oldest (lowest BigInt snowflake) incomplete `thread_reply` message ID
   * for `threadId` across `processing`, `failed`, `claimed`, and `in_progress` rows.
   */
  getOldestIncompleteThreadMessageId(threadId: string): string | null {
    const rows = this.db
      .prepare(
        `SELECT message_id FROM inbound_events
         WHERE (thread_id = ? OR channel_id = ?)
           AND target_kind IN ('thread_reply', 'thread_message')
           AND status IN ('processing', 'failed', 'claimed', 'in_progress')`
      )
      .all(threadId, threadId) as Array<Record<string, unknown>>;

    let oldest: string | null = null;
    for (const row of rows) {
      const messageId = toNullableString(row.message_id);
      if (!messageId) continue;
      if (oldest === null || compareDiscordSnowflakes(messageId, oldest) < 0) {
        oldest = messageId;
      }
    }
    return oldest;
  }

  /**
   * R2-02: Advances `thread_bindings.last_inbound_discord_message_id` monotonically ONLY up to
   * strictly below the oldest incomplete `thread_reply` gap (or up to the highest completed/ignored
   * `thread_reply` message_id when no incomplete gap remains), guaranteeing an earlier failed
   * thread message is never hidden by a newer succeeded message.
   */
  recomputeContiguousInboundWatermark(
    threadId: string,
    candidateMessageId?: string | null,
    nowIso = new Date().toISOString()
  ): RecomputeContiguousWatermarkResult {
    return this.runInTransaction(() => {
      const row = this.db
        .prepare("SELECT last_inbound_discord_message_id FROM thread_bindings WHERE thread_id = ?")
        .get(threadId) as Record<string, unknown> | undefined;
      if (!row) {
        return {
          advanced: false,
          previousMessageId: null,
          currentMessageId: null,
          blockedByMessageId: null
        };
      }

      const previousMessageId = toNullableString(row.last_inbound_discord_message_id);
      const oldestIncomplete = this.getOldestIncompleteThreadMessageId(threadId);

      const completedRows = this.db
        .prepare(
          `SELECT message_id FROM inbound_events
           WHERE (thread_id = ? OR channel_id = ?)
             AND target_kind IN ('thread_reply', 'thread_message')
             AND status IN ('completed', 'ignored')`
        )
        .all(threadId, threadId) as Array<Record<string, unknown>>;

      let bestTarget: string | null = null;
      const consider = (msgId: string | null): void => {
        if (!msgId) return;
        if (oldestIncomplete !== null && compareDiscordSnowflakes(msgId, oldestIncomplete) >= 0) {
          return;
        }
        if (bestTarget === null || compareDiscordSnowflakes(msgId, bestTarget) > 0) {
          bestTarget = msgId;
        }
      };

      for (const completed of completedRows) {
        consider(toNullableString(completed.message_id));
      }
      const trimmedCandidate = candidateMessageId?.trim() || null;
      consider(trimmedCandidate);

      if (
        !bestTarget ||
        (previousMessageId && compareDiscordSnowflakes(bestTarget, previousMessageId) <= 0)
      ) {
        return {
          advanced: false,
          previousMessageId,
          currentMessageId: previousMessageId,
          blockedByMessageId: oldestIncomplete
        };
      }

      this.db
        .prepare(
          `UPDATE thread_bindings
           SET last_inbound_discord_message_id = ?, updated_at = ?
           WHERE thread_id = ?`
        )
        .run(bestTarget, nowIso, threadId);

      return {
        advanced: true,
        previousMessageId,
        currentMessageId: bestTarget,
        blockedByMessageId: oldestIncomplete
      };
    });
  }

  /**
   * R3-05: Advances `thread_bindings.last_rest_scanned_discord_message_id` monotonically
   * (BigInt snowflake comparison) ONLY up to strictly below `getOldestIncompleteThreadMessageId`.
   * Called strictly by REST pagination (`backfillInboundThreads`), never by live Gateway handlers,
   * so a newer live reply can never skip an earlier Discord-only message during recovery.
   */
  advanceRestScannedWatermark(
    threadId: string,
    candidateMessageId: string,
    nowIso = new Date().toISOString()
  ): AdvanceRestScannedWatermarkResult {
    return this.runInTransaction(() => {
      const row = this.db
        .prepare(
          "SELECT last_rest_scanned_discord_message_id FROM thread_bindings WHERE thread_id = ?"
        )
        .get(threadId) as Record<string, unknown> | undefined;
      if (!row) {
        return {
          advanced: false,
          previousMessageId: null,
          currentMessageId: null,
          blockedByMessageId: null
        };
      }

      const previousMessageId = toNullableString(row.last_rest_scanned_discord_message_id);
      const oldestIncomplete = this.getOldestIncompleteThreadMessageId(threadId);
      const trimmedId = candidateMessageId.trim();

      if (
        !trimmedId ||
        (oldestIncomplete !== null &&
          compareDiscordSnowflakes(trimmedId, oldestIncomplete) >= 0) ||
        (previousMessageId !== null &&
          compareDiscordSnowflakes(trimmedId, previousMessageId) <= 0)
      ) {
        return {
          advanced: false,
          previousMessageId,
          currentMessageId: previousMessageId,
          blockedByMessageId: oldestIncomplete
        };
      }

      this.db
        .prepare(
          `UPDATE thread_bindings
           SET last_rest_scanned_discord_message_id = ?, updated_at = ?
           WHERE thread_id = ?`
        )
        .run(trimmedId, nowIso, threadId);

      return {
        advanced: true,
        previousMessageId,
        currentMessageId: trimmedId,
        blockedByMessageId: oldestIncomplete
      };
    });
  }

  // ---------- Inbound Events, Exclusive Execution Leases & Deliveries (P1-01 / A09) ----------

  /**
   * Atomically acquires an exclusive execution lease for an inbound Discord event.
   * - Never inserts/claims when `!hasFullContent`.
   * - Short-circuits completed/ignored events without re-executing.
   * - Rejects concurrent execution while another lease owner holds an unexpired processing lease.
   * - Reclaims expired processing leases, failed attempts, or legacy in-progress rows while
   *   preserving persisted intermediate artifacts (`createdIssueId`, `createdThreadId`).
   */
  acquireInboundEventLease(input: AcquireInboundEventLeaseInput): AcquireInboundEventLeaseResult {
    const eventKey = makeInboundEventKey(input.guildId, input.channelId, input.messageId);
    const nowMs = parseTimestampMs(input.nowIso);
    const nowIso = new Date(nowMs).toISOString();
    const ttlMs = Math.max(0, Math.floor(input.leaseTtlMs ?? DEFAULT_INBOUND_LEASE_TTL_MS));
    const leaseExpiresAt = new Date(nowMs + ttlMs).toISOString();
    const targetKind = input.targetKind ?? "inbound";

    // CRITICAL A09 INVARIANT: Content-missing events MUST NEVER claim or insert an owning row!
    if (!input.hasFullContent) {
      return {
        outcome: "deferred_empty_content",
        eventKey,
        event: this.getInboundEventLease(eventKey)
      };
    }

    return this.runInTransaction(() => {
      const existing = this.getInboundEventLease(eventKey);

      if (existing) {
        if (
          existing.status === "completed" ||
          existing.status === "ignored" ||
          existing.status === "needs_manual_recovery"
        ) {
          return {
            outcome: "already_completed",
            eventKey,
            event: existing
          };
        }

        if (input.insertOnly) {
          return { outcome: "locked_by_other", eventKey, event: existing };
        }

        if (
          existing.status === "processing" &&
          existing.leaseExpiresAt !== null &&
          isTimestampAfter(existing.leaseExpiresAt, nowIso) &&
          existing.leaseOwner !== input.leaseOwner
        ) {
          return {
            outcome: "locked_by_other",
            eventKey,
            event: existing
          };
        }

        const nextContent = existing.content.length > 0 ? existing.content : input.content;
        const preservedIssueId = existing.createdIssueId ?? existing.rootIssueId ?? input.rootIssueId ?? null;
        const preservedThreadId = existing.createdThreadId ?? existing.threadId ?? input.threadId ?? null;
        const nextRawMentionsJson = input.rawMentionsJson ?? existing.rawMentionsJson ?? null;
        const nextReplyAuthorId = input.replyAuthorId ?? existing.replyAuthorId ?? null;
        const nextInteractionPayloadJson =
          input.interactionPayloadJson ?? existing.interactionPayloadJson ?? null;

        this.db
          .prepare(
            `UPDATE inbound_events
             SET content = ?,
                 content_complete = 1,
                 received_by_bot = ?,
                 lease_owner = ?,
                 lease_expires_at = ?,
                 created_issue_id = ?,
                 created_thread_id = ?,
                 root_issue_id = ?,
                 thread_id = ?,
                 raw_mentions_json = ?,
                 reply_author_id = ?,
                 interaction_payload_json = ?,
                 status = 'processing',
                 last_error = NULL,
                 updated_at = ?
             WHERE event_key = ?`
          )
          .run(
            nextContent,
            input.receivedByBot,
            input.leaseOwner,
            leaseExpiresAt,
            preservedIssueId,
            preservedThreadId,
            preservedIssueId,
            preservedThreadId,
            nextRawMentionsJson,
            nextReplyAuthorId,
            nextInteractionPayloadJson,
            nowIso,
            eventKey
          );

        return {
          outcome: "acquired",
          eventKey,
          event: this.getInboundEventLease(eventKey)!,
          isRecovery: true
        };
      }

      this.db
        .prepare(
          `INSERT INTO inbound_events (
            event_key, guild_id, channel_id, message_id, author_discord_user_id,
            content, content_complete, target_kind, received_by_bot,
            lease_owner, lease_expires_at, created_issue_id, created_thread_id,
            root_issue_id, thread_id, raw_mentions_json, reply_author_id,
            interaction_payload_json, status, last_error, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, 'processing', NULL, ?, ?)`
        )
        .run(
          eventKey,
          input.guildId,
          input.channelId,
          input.messageId,
          input.authorId,
          input.content,
          targetKind,
          input.receivedByBot,
          input.leaseOwner,
          leaseExpiresAt,
          input.rootIssueId ?? null,
          input.threadId ?? null,
          input.rawMentionsJson ?? null,
          input.replyAuthorId ?? null,
          input.interactionPayloadJson ?? null,
          nowIso,
          nowIso
        );

      return {
        outcome: "acquired",
        eventKey,
        event: this.getInboundEventLease(eventKey)!,
        isRecovery: false
      };
    });
  }

  getInboundEventLease(eventKey: string): InboundEventLeaseRecord | null {
    const row = this.db
      .prepare("SELECT * FROM inbound_events WHERE event_key = ?")
      .get(eventKey) as Record<string, unknown> | undefined;
    return row ? mapInboundEventLeaseRow(row) : null;
  }

  /**
   * Atomically persists intermediate external side-effect artifacts (`createdIssueId`,
   * `createdThreadId`) immediately after creation so crash/timeout recovery never creates
   * a second issue or second thread.
   */
  recordInboundArtifacts(
    eventKey: string,
    artifacts: InboundEventArtifactsPatch,
    nowIso = new Date().toISOString()
  ): InboundEventLeaseRecord | null {
    return this.runInTransaction(() => {
      const existing = this.getInboundEventLease(eventKey);
      if (!existing) return null;

      const nextIssueId =
        artifacts.createdIssueId !== undefined
          ? artifacts.createdIssueId
          : (existing.createdIssueId ?? existing.rootIssueId);
      const nextThreadId =
        artifacts.createdThreadId !== undefined
          ? artifacts.createdThreadId
          : (existing.createdThreadId ?? existing.threadId);
      const nextInteractionPayloadJson =
        artifacts.interactionPayloadJson !== undefined
          ? artifacts.interactionPayloadJson
          : existing.interactionPayloadJson;

      this.db
        .prepare(
          `UPDATE inbound_events
           SET created_issue_id = ?,
               created_thread_id = ?,
               root_issue_id = ?,
               thread_id = ?,
               interaction_payload_json = ?,
               updated_at = ?
           WHERE event_key = ?`
        )
        .run(
          nextIssueId,
          nextThreadId,
          nextIssueId,
          nextThreadId,
          nextInteractionPayloadJson,
          nowIso,
          eventKey
        );

      return this.getInboundEventLease(eventKey);
    });
  }

  renewInboundEventLease(
    eventKey: string,
    leaseOwner: string,
    nowIso = new Date().toISOString(),
    leaseTtlMs = DEFAULT_INBOUND_LEASE_TTL_MS
  ): boolean {
    const nowMs = parseTimestampMs(nowIso);
    const normalizedNow = new Date(nowMs).toISOString();
    const ttlMs = Math.max(0, Math.floor(leaseTtlMs));
    const leaseExpiresAt = new Date(nowMs + ttlMs).toISOString();
    return this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `UPDATE inbound_events
           SET lease_expires_at = ?, updated_at = ?
           WHERE event_key = ? AND status = 'processing' AND lease_owner = ?`
        )
        .run(leaseExpiresAt, normalizedNow, eventKey, leaseOwner);
      return Number(res.changes) === 1;
    });
  }

  /**
   * Atomically finalizes or releases an active inbound execution lease.
   * Fenced by `leaseOwner` so a stale/expired worker cannot clobber a reclaimed lease.
   * `needs_manual_recovery` is terminal (excluded from automatic retries) and preserves `last_error`.
   */
  releaseInboundEventLease(
    eventKey: string,
    leaseOwner: string,
    status: "completed" | "failed" | "ignored" | "needs_manual_recovery",
    nowIso = new Date().toISOString(),
    errorMessage?: string | null
  ): boolean {
    const normalizedNow = normalizeIsoTimestamp(nowIso);
    const nextError =
      status === "failed" || status === "needs_manual_recovery"
        ? (errorMessage ?? null)
        : null;
    return this.runInTransaction(() => {
      const res = this.db
        .prepare(
          `UPDATE inbound_events
           SET status = ?,
               lease_owner = NULL,
               lease_expires_at = NULL,
               last_error = ?,
               updated_at = ?
           WHERE event_key = ?
             AND status = 'processing'
             AND lease_owner = ?`
        )
        .run(status, nextError, normalizedNow, eventKey, leaseOwner);
      return Number(res.changes) === 1;
    });
  }

  listIncompleteInboundEvents(nowIso = new Date().toISOString()): InboundEventLeaseRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM inbound_events
         WHERE status IN ('failed', 'claimed', 'in_progress', 'processing')
         ORDER BY CAST(message_id AS INTEGER) ASC, created_at ASC, event_key ASC`
      )
      .all() as Record<string, unknown>[];
    return rows
      .map(mapInboundEventLeaseRow)
      .filter(
        (ev) =>
          ev.status !== "processing" ||
          ev.leaseExpiresAt === null ||
          !isTimestampAfter(ev.leaseExpiresAt, nowIso)
      )
      .sort(
        (a, b) =>
          compareDiscordSnowflakes(a.messageId, b.messageId) ||
          compareTimestamps(a.createdAt, b.createdAt) ||
          (a.eventKey < b.eventKey ? -1 : a.eventKey > b.eventKey ? 1 : 0)
      );
  }

  /**
   * R4-04: Returns incomplete `slash_task` creation records eligible for automatic recovery.
   * Terminal states (`completed`, `ignored`, `needs_manual_recovery`) are never returned.
   */
  listPendingTaskCreations(nowIso = new Date().toISOString()): InboundEventLeaseRecord[] {
    return this.listIncompleteInboundEvents(nowIso).filter(
      (ev) => ev.targetKind === "slash_task"
    );
  }

  claimInboundEvent(input: ClaimInboundEventInput): ClaimInboundEventResult {
    const eventKey = makeInboundEventKey(input.guildId, input.channelId, input.messageId);
    const now = input.nowIso ?? new Date().toISOString();

    return this.runInTransaction(() => {
      const existing = this.getInboundEvent(eventKey);

      // CRITICAL A09 INVARIANT: Content-missing events from non-content-intent bots MUST NOT claim dedupe key!
      if (!input.contentComplete) {
        return {
          claimed: false,
          isReplay: existing !== null,
          reason: "content_incomplete",
          eventKey,
          event: existing
        };
      }

      if (existing) {
        return {
          claimed: false,
          isReplay: true,
          reason: "already_claimed",
          eventKey,
          event: existing
        };
      }

      this.db
        .prepare(
          `INSERT INTO inbound_events (
            event_key, guild_id, channel_id, message_id, author_discord_user_id,
            content, content_complete, target_kind, root_issue_id, thread_id,
            interaction_payload_json, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, NULL, ?, 'claimed', ?, ?)`
        )
        .run(
          eventKey,
          input.guildId,
          input.channelId,
          input.messageId,
          input.authorDiscordUserId,
          input.content,
          input.targetKind,
          input.interactionPayloadJson ?? null,
          now,
          now
        );

      return {
        claimed: true,
        isReplay: false,
        eventKey,
        event: this.getInboundEvent(eventKey)
      };
    });
  }

  getInboundEvent(eventKey: string): InboundEventRecord | null {
    const row = this.db
      .prepare("SELECT * FROM inbound_events WHERE event_key = ?")
      .get(eventKey) as Record<string, unknown> | undefined;
    return row ? mapInboundEventRow(row) : null;
  }

  updateInboundEvent(
    eventKey: string,
    patch: {
      status?: InboundEventStatus;
      rootIssueId?: string | null;
      threadId?: string | null;
      interactionPayloadJson?: string | null;
      lastError?: string | null;
    },
    nowIso = new Date().toISOString()
  ): void {
    this.runInTransaction(() => {
      const existing = this.getInboundEventLease(eventKey);
      if (!existing) return;
      const nextIssueId =
        patch.rootIssueId !== undefined ? patch.rootIssueId : existing.rootIssueId;
      const nextThreadId = patch.threadId !== undefined ? patch.threadId : existing.threadId;
      const nextInteractionPayloadJson =
        patch.interactionPayloadJson !== undefined
          ? patch.interactionPayloadJson
          : existing.interactionPayloadJson;
      const nextStatus = patch.status ?? existing.status;
      const nextLastError =
        patch.lastError !== undefined ? patch.lastError : existing.lastError;
      const clearLease =
        nextStatus === "completed" ||
        nextStatus === "ignored" ||
        nextStatus === "needs_manual_recovery";
      this.db
        .prepare(
          `UPDATE inbound_events
           SET status = ?,
               root_issue_id = ?,
               thread_id = ?,
               created_issue_id = COALESCE(?, created_issue_id),
               created_thread_id = COALESCE(?, created_thread_id),
               interaction_payload_json = ?,
               last_error = ?,
               lease_owner = CASE WHEN ? THEN NULL ELSE lease_owner END,
               lease_expires_at = CASE WHEN ? THEN NULL ELSE lease_expires_at END,
               updated_at = ?
           WHERE event_key = ?`
        )
        .run(
          nextStatus,
          nextIssueId,
          nextThreadId,
          nextIssueId,
          nextThreadId,
          nextInteractionPayloadJson,
          nextLastError,
          clearLease ? 1 : 0,
          clearLease ? 1 : 0,
          nowIso,
          eventKey
        );
    });
  }

  ensureInboundDeliverySteps(
    eventKey: string,
    recipientKeys: string[],
    nowIso = new Date().toISOString()
  ): InboundDeliveryRecord[] {
    return this.runInTransaction(() => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO inbound_deliveries (
          event_key, recipient_key, status, result_ref, last_error, attempts, updated_at
        ) VALUES (?, ?, 'pending', NULL, NULL, 0, ?)`
      );
      for (const recipientKey of recipientKeys) {
        stmt.run(eventKey, recipientKey, nowIso);
      }
      return this.listInboundDeliveries(eventKey);
    });
  }

  listInboundDeliveries(eventKey: string): InboundDeliveryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM inbound_deliveries WHERE event_key = ? ORDER BY recipient_key ASC")
      .all(eventKey) as Record<string, unknown>[];
    return rows.map(mapInboundDeliveryRow);
  }

  markInboundDeliveryStatus(
    eventKey: string,
    recipientKey: string,
    status: InboundDeliveryStatus,
    details?: { resultRef?: string | null; lastError?: string | null },
    nowIso = new Date().toISOString()
  ): void {
    this.db
      .prepare(
        `UPDATE inbound_deliveries
         SET status = ?,
             result_ref = COALESCE(?, result_ref),
             last_error = ?,
             attempts = attempts + 1,
             updated_at = ?
         WHERE event_key = ? AND recipient_key = ?`
      )
      .run(
        status,
        details?.resultRef ?? null,
        details?.lastError ?? null,
        nowIso,
        eventKey,
        recipientKey
      );
  }

  // ---------- Issue Cursors & Outbox (Atomic Cursor + Enqueue) ----------

  getIssueCursor(issueId: string): IssueCursorRecord | null {
    const row = this.db
      .prepare("SELECT * FROM issue_cursors WHERE issue_id = ?")
      .get(issueId) as Record<string, unknown> | undefined;
    return row ? mapIssueCursorRow(row) : null;
  }

  private insertOutboxItemsInTx(
    items: EnqueueOutboxItem[],
    nowIso: string
  ): { insertedCount: number; insertedCommentIds: string[] } {
    if (items.length === 0) {
      return { insertedCount: 0, insertedCommentIds: [] };
    }
    const insertOutbox = this.db.prepare(
      `INSERT OR IGNORE INTO outbox_deliveries (
        issue_id, source_issue_id, comment_id, thread_id, revision, chunk_index, chunk_total,
        bot_role, source_tag, origin_marker, payload_text, status, attempts,
        next_retry_at, discord_message_id, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, NULL, ?, ?)`
    );

    let insertedCount = 0;
    const insertedCommentIdSet = new Set<string>();
    for (const item of items) {
      const res = insertOutbox.run(
        item.issueId,
        item.sourceIssueId ?? item.issueId,
        item.commentId,
        item.threadId,
        item.revision,
        item.chunkIndex,
        item.chunkTotal,
        item.botRole,
        item.sourceTag,
        item.originMarker,
        item.payloadText,
        nowIso,
        nowIso
      );
      if (Number(res.changes) > 0) {
        insertedCount += 1;
        insertedCommentIdSet.add(item.commentId);
      }
    }

    return {
      insertedCount,
      insertedCommentIds: Array.from(insertedCommentIdSet)
    };
  }

  private resolveRootIssueIdInTx(
    issueId: string,
    threadId: string,
    explicitRootIssueId: string | undefined,
    existingCursor: IssueCursorRecord | null
  ): string {
    if (explicitRootIssueId) return explicitRootIssueId;
    if (existingCursor?.rootIssueId) return existingCursor.rootIssueId;
    const binding = this.getThreadBindingByThreadId(threadId);
    if (binding?.rootIssueId) return binding.rootIssueId;
    return issueId;
  }

  /**
   * P1-02: Atomically enqueues outbox items from ONE contiguous ascending forward page
   * (`order=asc`) and advances `issue_cursors.last_comment_id` + `last_comment_created_at`
   * monotonically ONLY to the end of that contiguous page.
   */
  enqueueForwardPageAndAdvanceCursor(params: EnqueueForwardPageInput): EnqueueCursorResult {
    const now = params.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const { insertedCount, insertedCommentIds } = this.insertOutboxItemsInTx(params.items, now);
      const existing = this.getIssueCursor(params.issueId);
      const rootIssueId = this.resolveRootIssueIdInTx(
        params.issueId,
        params.threadId,
        params.rootIssueId,
        existing
      );

      const advance = shouldAdvanceCommentCursor(
        existing,
        params.nextCursorCommentId,
        params.nextCursorCreatedAt
      );
      const nextLastCommentId = advance
        ? params.nextCursorCommentId
        : (existing?.lastCommentId ?? null);
      const nextLastCommentCreatedAt = advance
        ? (params.nextCursorCreatedAt ?? existing?.lastCommentCreatedAt ?? null)
        : (existing?.lastCommentCreatedAt ?? null);

      this.db
        .prepare(
          `INSERT INTO issue_cursors (
            issue_id, root_issue_id, last_comment_id, last_comment_created_at, last_rescan_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(issue_id) DO UPDATE SET
            root_issue_id = excluded.root_issue_id,
            last_comment_id = excluded.last_comment_id,
            last_comment_created_at = excluded.last_comment_created_at,
            updated_at = excluded.updated_at`
        )
        .run(
          params.issueId,
          rootIssueId,
          nextLastCommentId,
          nextLastCommentCreatedAt,
          existing?.lastRescanAt ?? null,
          now
        );

      return {
        insertedCount,
        insertedCommentIds,
        cursor: this.getIssueCursor(params.issueId)!
      };
    });
  }

  /**
   * P1-02: Atomically enqueues deduped outbox items discovered during a tail rescan window
   * and updates ONLY `last_rescan_at` — NEVER modifies `last_comment_id` or `last_comment_created_at`
   * so unwalked intermediate backlog pages can never be skipped.
   */
  enqueueRescanOnlyWithoutAdvancingCursor(params: EnqueueRescanOnlyInput): EnqueueCursorResult {
    const now = params.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const { insertedCount, insertedCommentIds } = this.insertOutboxItemsInTx(params.items, now);
      const existing = this.getIssueCursor(params.issueId);

      if (existing) {
        this.db
          .prepare(
            `UPDATE issue_cursors
             SET last_rescan_at = ?, updated_at = ?
             WHERE issue_id = ?`
          )
          .run(now, now, params.issueId);
      } else {
        const rootIssueId = this.resolveRootIssueIdInTx(
          params.issueId,
          params.threadId,
          params.rootIssueId,
          null
        );
        this.db
          .prepare(
            `INSERT INTO issue_cursors (
              issue_id, root_issue_id, last_comment_id, last_comment_created_at, last_rescan_at, updated_at
            ) VALUES (?, ?, NULL, NULL, ?, ?)`
          )
          .run(params.issueId, rootIssueId, now, now);
      }

      return {
        insertedCount,
        insertedCommentIds,
        cursor: this.getIssueCursor(params.issueId)!
      };
    });
  }

  enqueueOutboxItems(items: EnqueueOutboxItem[], nowIso = new Date().toISOString()): number {
    return this.runInTransaction(() => this.insertOutboxItemsInTx(items, nowIso).insertedCount);
  }

  listPendingOutbox(nowIso = new Date().toISOString(), limit = 50): OutboxDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_deliveries
         WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(nowIso, limit) as Record<string, unknown>[];
    return rows.map(mapOutboxRow);
  }

  listOutboxByStatus(status: OutboxStatus, limit = 100, roles?: BotRole[]): OutboxDeliveryRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM outbox_deliveries WHERE status = :status
        AND (:roles IS NULL OR bot_role IN (SELECT value FROM json_each(:roles)))
        ORDER BY id ASC LIMIT :size`)
      .all({ status, size: limit, roles: roles ? JSON.stringify(roles) : null }) as Record<string, unknown>[];
    return rows.map(mapOutboxRow);
  }

  // Rank only narrow keys. Payloads are fetched for the selected batch, never for
  // an offline backlog. A lane stops at its first in-flight, unknown or deferred row.
  selectOutboxBatch(nowIso: string, limit: number, online: BotRole[], onlyRole?: BotRole) {
    const rows = this.db.prepare(`
      WITH lanes AS (
        SELECT id, bot_role, status, next_retry_at,
          ROW_NUMBER() OVER lane AS position,
          MAX(status != 'pending' OR COALESCE(next_retry_at > :now, 0)) OVER lane AS blocked
        FROM outbox_deliveries
        WHERE status IN ('pending', 'delivery_unknown', 'in_flight')
          AND (:role IS NULL OR bot_role = :role)
        WINDOW lane AS (PARTITION BY thread_id, bot_role ORDER BY id ROWS UNBOUNDED PRECEDING)
      ), due AS (
        SELECT id, position, blocked, bot_role IN (SELECT value FROM json_each(:online)) AS available
        FROM lanes WHERE status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= :now)
      ), batch AS (
        SELECT id FROM due WHERE available AND NOT blocked ORDER BY position, id LIMIT :size
      ), stats AS (
        SELECT COUNT(*) FILTER (WHERE blocked) AS backpressure,
               COUNT(*) FILTER (WHERE NOT available AND position = 1) AS offline
        FROM due
      )
      SELECT stats.*, d.* FROM stats LEFT JOIN batch ON true
      LEFT JOIN outbox_deliveries d ON d.id = batch.id ORDER BY batch.id
    `).all({ now: nowIso, role: onlyRole ?? null, online: JSON.stringify(online), size: limit }) as Record<string, unknown>[];
    return {
      pending: rows.filter(r => r.id != null).map(mapOutboxRow),
      skippedOrderedBackpressure: Number(rows[0]!.backpressure),
      skippedBotOffline: Number(rows[0]!.offline)
    };
  }

  listOutboxForThread(threadId: string): OutboxDeliveryRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM outbox_deliveries WHERE thread_id = ? ORDER BY id ASC")
      .all(threadId) as Record<string, unknown>[];
    return rows.map(mapOutboxRow);
  }

  findSentOutboxByComment(issueId: string, commentId: string): OutboxDeliveryRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM outbox_deliveries
         WHERE issue_id = ? AND comment_id = ? AND status = 'sent' AND discord_message_id IS NOT NULL
         ORDER BY chunk_index ASC`
      )
      .all(issueId, commentId) as Record<string, unknown>[];
    return rows.map(mapOutboxRow);
  }

  cancelPendingOutboxByComment(
    issueId: string,
    commentId: string,
    nowIso = new Date().toISOString()
  ): number {
    const res = this.db
      .prepare(
        `UPDATE outbox_deliveries
         SET status = 'retracted', last_error = 'retracted_before_send', updated_at = ?
         WHERE issue_id = ? AND comment_id = ? AND status IN ('pending', 'delivery_unknown')`
      )
      .run(nowIso, issueId, commentId);
    return Number(res.changes);
  }

  // The sole writer can interleave a retract, reconnect or second poll while
  // a REST probe awaits a page. A stale probe must never reopen a newer attempt.
  isCurrentOutboxAttempt(row: OutboxDeliveryRecord): boolean {
    return Boolean(this.db.prepare(
      "SELECT 1 FROM outbox_deliveries WHERE id = ? AND status = ? AND attempts = ? AND updated_at = ?"
    ).get(row.id, row.status, row.attempts, row.updatedAt));
  }

  markOutboxInFlight(id: number, nowIso = new Date().toISOString()): boolean {
    const res = this.db
      .prepare(
        `UPDATE outbox_deliveries
         SET status = 'in_flight', attempts = attempts + 1, updated_at = ?
         WHERE id = ? AND status = 'pending' AND (next_retry_at IS NULL OR next_retry_at <= ?)
           AND NOT EXISTS (
             SELECT 1 FROM outbox_deliveries earlier
             WHERE earlier.status IN ('pending', 'in_flight', 'delivery_unknown')
               AND earlier.id < outbox_deliveries.id
               AND earlier.thread_id = outbox_deliveries.thread_id
               AND earlier.bot_role = outbox_deliveries.bot_role
           )`
      )
      .run(nowIso, id, nowIso);
    return Number(res.changes) === 1;
  }

  markOutboxSent(
    id: number,
    discordMessageId: string,
    nowIso = new Date().toISOString()
  ): DeliveryReceiptRecord | null {
    return this.runInTransaction(() => {
      const row = this.db
        .prepare("SELECT * FROM outbox_deliveries WHERE id = ?")
        .get(id) as Record<string, unknown> | undefined;
      if (!row) return null;
      const item = mapOutboxRow(row);

      this.db
        .prepare(
          `UPDATE outbox_deliveries
           SET status = 'sent', discord_message_id = ?, next_retry_at = NULL, last_error = NULL, updated_at = ?
           WHERE id = ?`
        )
        .run(discordMessageId, nowIso, id);

      this.db
        .prepare(
          `INSERT INTO delivery_receipts (
            outbox_id, bot_role, thread_id, discord_message_id, delivered_at, retracted_at, retraction_status
          ) VALUES (?, ?, ?, ?, ?, NULL, NULL)
          ON CONFLICT(outbox_id) DO UPDATE SET
            discord_message_id = excluded.discord_message_id,
            delivered_at = excluded.delivered_at`
        )
        .run(id, item.botRole, item.threadId, discordMessageId, nowIso);

      return this.getDeliveryReceipt(id);
    });
  }

  markOutboxRetry(
    id: number,
    nextRetryAt: string,
    error: string,
    nowIso = new Date().toISOString()
  ): void {
    this.db
      .prepare(
        `UPDATE outbox_deliveries
         SET status = 'pending', next_retry_at = ?, last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(nextRetryAt, error, nowIso, id);
  }

  markOutboxDeliveryUnknown(id: number, error: string, nowIso = new Date().toISOString()): void {
    this.db
      .prepare(
        `UPDATE outbox_deliveries
         SET status = 'delivery_unknown', last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(error, nowIso, id);
  }

  markOutboxDeadLetter(id: number, error: string, nowIso = new Date().toISOString()): void {
    this.db
      .prepare(
        `UPDATE outbox_deliveries
         SET status = 'dead_letter', last_error = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(error, nowIso, id);
  }

  private quarantineOutboxWhere(
    whereClause: string,
    params: Array<string | number>,
    reason: string,
    nowIso: string
  ): number {
    const res = this.db
      .prepare(
        `UPDATE outbox_deliveries
         SET status = 'scope_mismatch', next_retry_at = NULL, last_error = ?, updated_at = ?
         WHERE ${whereClause} AND status IN ('pending', 'in_flight', 'delivery_unknown')`
      )
      .run(formatScopeMismatchError(reason), nowIso, ...params);
    return Number(res.changes);
  }

  /** R4-03: Permanently quarantines a single non-terminal outbox row on scope mismatch. */
  markOutboxScopeMismatch(id: number, reason: string, nowIso = new Date().toISOString()): boolean {
    return this.quarantineOutboxWhere("id = ?", [id], reason, nowIso) === 1;
  }

  /** R4-03: Permanently quarantines all non-terminal outbox rows for a thread on root scope mismatch. */
  quarantineOutboxForThread(
    threadId: string,
    reason: string,
    nowIso = new Date().toISOString()
  ): number {
    return this.quarantineOutboxWhere("thread_id = ?", [threadId], reason, nowIso);
  }

  /** R4-03: Permanently quarantines non-terminal outbox rows for a specific issue/sourceIssue in a thread. */
  quarantineOutboxForIssue(
    threadId: string,
    issueId: string,
    reason: string,
    nowIso = new Date().toISOString()
  ): number {
    return this.quarantineOutboxWhere(
      "thread_id = ? AND (issue_id = ? OR source_issue_id = ?)",
      [threadId, issueId, issueId],
      reason,
      nowIso
    );
  }

  markOutboxRetracted(
    id: number,
    retractionStatus: string,
    nowIso = new Date().toISOString()
  ): void {
    this.runInTransaction(() => {
      this.db
        .prepare(
          `UPDATE outbox_deliveries
           SET status = 'retracted', updated_at = ?
           WHERE id = ?`
        )
        .run(nowIso, id);
      this.db
        .prepare(
          `UPDATE delivery_receipts
           SET retracted_at = ?, retraction_status = ?
           WHERE outbox_id = ?`
        )
        .run(nowIso, retractionStatus, id);
    });
  }

  /**
   * Crash-safety invariant (A05): any outbox row left in `in_flight` from a crashed
   * process has unknown delivery status and MUST be reconciled via Discord history
   * before retrying so we never double-post blindly.
   */
  recoverStaleInFlightOnStartup(nowIso = new Date().toISOString()): number {
    const res = this.db
      .prepare(
        `UPDATE outbox_deliveries
         SET status = 'delivery_unknown',
             last_error = COALESCE(last_error, 'Process restarted while send was in_flight'),
             updated_at = ?
         WHERE status = 'in_flight'`
      )
      .run(nowIso);
    return Number(res.changes);
  }

  getDeliveryReceipt(outboxId: number): DeliveryReceiptRecord | null {
    const row = this.db
      .prepare("SELECT * FROM delivery_receipts WHERE outbox_id = ?")
      .get(outboxId) as Record<string, unknown> | undefined;
    return row ? mapReceiptRow(row) : null;
  }

  // ---------- Approval Challenges (P1-03 / A07 Durable Dedupe & Atomic Single-Use Nonce) ----------

  createApprovalChallenge(input: {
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
    discordMessageId?: string | null;
    createdBySync?: boolean;
    nowIso?: string;
  }): ApprovalChallengeDetailRecord {
    const now = input.nowIso ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO approval_challenges (
          nonce, discord_user_id, paperclip_user_id, issue_id, thread_id,
          stage_id, stage_attempt_id, action, candidate_sha, reviewed_decision_id, expires_at,
          consumed_at, consumed_outcome, discord_message_id, created_by_sync, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`
      )
      .run(
        input.nonce,
        input.discordUserId,
        input.paperclipUserId,
        input.issueId,
        input.threadId,
        input.stageId,
        input.stageAttemptId,
        input.action,
        input.candidateSha,
        input.reviewedDecisionId ?? null,
        input.expiresAt,
        input.discordMessageId ?? null,
        input.createdBySync ? 1 : 0,
        now
      );
    return this.getApprovalChallenge(input.nonce)!;
  }

  getApprovalChallenge(nonce: string): ApprovalChallengeDetailRecord | null {
    const row = this.db
      .prepare("SELECT * FROM approval_challenges WHERE nonce = ?")
      .get(nonce) as Record<string, unknown> | undefined;
    return row ? mapApprovalChallengeRow(row) : null;
  }

  /**
   * P1-03 / R4-01: Checks whether a non-consumed (unexpired if `nowIso` given) or already-posted
   * accepted approval challenge already exists for this exact `(issueId, stageId,
   * stageAttemptId, candidateSha[, reviewedDecisionId])` so polling ticks and process restarts
   * never emit duplicate approval cards.
   */
  findActiveApprovalChallengeForStage(params: {
    issueId: string;
    stageId: string;
    stageAttemptId: string;
    candidateSha: string;
    reviewedDecisionId?: string | null;
    discordUserId?: string;
    nowIso?: string;
  }): ApprovalChallengeDetailRecord | null {
    const queryParams: string[] = [
      params.issueId,
      params.stageId,
      params.stageAttemptId,
      params.candidateSha
    ];
    let extraClauses = "";
    if (params.discordUserId) {
      extraClauses += " AND discord_user_id = ?";
      queryParams.push(params.discordUserId);
    }
    if (params.reviewedDecisionId !== undefined) {
      if (params.reviewedDecisionId === null) {
        extraClauses += " AND reviewed_decision_id IS NULL";
      } else {
        extraClauses += " AND reviewed_decision_id = ?";
        queryParams.push(params.reviewedDecisionId);
      }
    }

    const rows = this.db
      .prepare(
        `SELECT * FROM approval_challenges
         WHERE issue_id = ?
           AND stage_id = ?
           AND stage_attempt_id = ?
           AND candidate_sha = ?
           ${extraClauses}
           AND (
             consumed_at IS NULL
             OR (
               discord_message_id IS NOT NULL
               AND (consumed_outcome IS NULL OR consumed_outcome NOT LIKE 'invalidated:%')
             )
           )
         ORDER BY (consumed_at IS NULL) DESC, (discord_message_id IS NOT NULL) DESC, created_at ASC, nonce ASC`
      )
      .all(...queryParams) as Record<string, unknown>[];

    for (const row of rows) {
      const challenge = mapApprovalChallengeRow(row);
      if (challenge.consumedAt === null) {
        if (params.nowIso && !isTimestampAfter(challenge.expiresAt, params.nowIso)) {
          continue;
        }
        return challenge;
      }
      return challenge;
    }
    return null;
  }

  listOpenApprovalChallengesForIssue(issueId: string): ApprovalChallengeDetailRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM approval_challenges
         WHERE issue_id = ? AND consumed_at IS NULL
         ORDER BY created_at ASC, nonce ASC`
      )
      .all(issueId) as Record<string, unknown>[];
    return rows.map(mapApprovalChallengeRow);
  }

  recordApprovalCardMessageId(nonce: string, discordMessageId: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE approval_challenges
         SET discord_message_id = ?
         WHERE nonce = ?`
      )
      .run(discordMessageId, nonce);
    return Number(res.changes) === 1;
  }

  /**
   * P1-03: Atomically invalidates open approval challenges for `issueId` when the live
   * approval stage changes, finishes (`activeStageId` or `activeStageAttemptId` is null),
   * or when an open challenge's TTL has expired (`expires_at <= nowIso`).
   */
  invalidateApprovalChallengesForStageChange(
    issueId: string,
    activeStageId: string | null,
    activeStageAttemptId: string | null,
    nowIso = new Date().toISOString(),
    reason = "stage_changed"
  ): number {
    return this.runInTransaction(() => {
      const open = this.listOpenApprovalChallengesForIssue(issueId);
      if (open.length === 0) return 0;

      const updateStmt = this.db.prepare(
        `UPDATE approval_challenges
         SET consumed_at = ?, consumed_outcome = ?
         WHERE nonce = ? AND consumed_at IS NULL`
      );

      let invalidated = 0;
      for (const ch of open) {
        const stageChanged =
          !activeStageId ||
          !activeStageAttemptId ||
          ch.stageId !== activeStageId ||
          ch.stageAttemptId !== activeStageAttemptId;
        const expired = !isTimestampAfter(ch.expiresAt, nowIso);

        if (stageChanged) {
          const res = updateStmt.run(nowIso, `invalidated:${reason}`, ch.nonce);
          invalidated += Number(res.changes);
        } else if (expired) {
          const res = updateStmt.run(nowIso, "invalidated:expired", ch.nonce);
          invalidated += Number(res.changes);
        }
      }
      return invalidated;
    });
  }

  invalidateApprovalChallenge(
    nonce: string,
    reason: string,
    nowIso = new Date().toISOString()
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE approval_challenges
         SET consumed_at = ?, consumed_outcome = ?
         WHERE nonce = ? AND consumed_at IS NULL`
      )
      .run(nowIso, `invalidated:${reason}`, nonce);
    return Number(res.changes) === 1;
  }

  consumeApprovalChallengeAtomically(params: {
    nonce: string;
    discordUserId: string;
    issueId: string;
    stageId: string;
    stageAttemptId: string;
    candidateSha: string;
    reviewedDecisionId?: string | null;
    outcomeLabel: string;
    nowIso?: string;
  }): ConsumeChallengeResult {
    const now = params.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const challenge = this.getApprovalChallenge(params.nonce);
      if (!challenge) {
        return { ok: false, reason: "not_found" };
      }
      if (challenge.discordUserId !== params.discordUserId) {
        return { ok: false, reason: "user_mismatch", challenge };
      }
      if (challenge.issueId !== params.issueId) {
        return { ok: false, reason: "issue_mismatch", challenge };
      }
      if (challenge.consumedOutcome === "invalidated:candidate_sha_changed") {
        return { ok: false, reason: "sha_mismatch", challenge };
      }
      if (challenge.consumedOutcome === "invalidated:expired") {
        return { ok: false, reason: "expired", challenge };
      }
      if (challenge.consumedAt !== null) {
        if (challenge.consumedOutcome?.startsWith("invalidated:")) {
          if (challenge.stageId !== params.stageId) {
            return { ok: false, reason: "stage_mismatch", challenge };
          }
          if (challenge.stageAttemptId !== params.stageAttemptId) {
            return { ok: false, reason: "attempt_mismatch", challenge };
          }
          if (challenge.candidateSha !== params.candidateSha) {
            return { ok: false, reason: "sha_mismatch", challenge };
          }
          if (
            params.reviewedDecisionId !== undefined &&
            (challenge.reviewedDecisionId ?? null) !== (params.reviewedDecisionId ?? null)
          ) {
            return { ok: false, reason: "decision_mismatch", challenge };
          }
        }
        return { ok: false, reason: "already_consumed", challenge };
      }
      if (!isTimestampAfter(challenge.expiresAt, now)) {
        return { ok: false, reason: "expired", challenge };
      }
      if (challenge.candidateSha !== params.candidateSha) {
        return { ok: false, reason: "sha_mismatch", challenge };
      }
      if (challenge.stageId !== params.stageId) {
        return { ok: false, reason: "stage_mismatch", challenge };
      }
      if (challenge.stageAttemptId !== params.stageAttemptId) {
        return { ok: false, reason: "attempt_mismatch", challenge };
      }
      if (
        params.reviewedDecisionId !== undefined &&
        (challenge.reviewedDecisionId ?? null) !== (params.reviewedDecisionId ?? null)
      ) {
        return { ok: false, reason: "decision_mismatch", challenge };
      }

      const res = this.db
        .prepare(
          `UPDATE approval_challenges
           SET consumed_at = ?, consumed_outcome = ?
           WHERE nonce = ? AND consumed_at IS NULL`
        )
        .run(now, params.outcomeLabel, params.nonce);

      if (Number(res.changes) !== 1) {
        return {
          ok: false,
          reason: "already_consumed",
          challenge: this.getApprovalChallenge(params.nonce) ?? challenge
        };
      }

      return {
        ok: true,
        challenge: this.getApprovalChallenge(params.nonce)!
      };
    });
  }

  invalidateChallengesForIssue(
    issueId: string,
    reason: string,
    nowIso = new Date().toISOString()
  ): number {
    const res = this.db
      .prepare(
        `UPDATE approval_challenges
         SET consumed_at = ?, consumed_outcome = ?
         WHERE issue_id = ? AND consumed_at IS NULL`
      )
      .run(nowIso, `invalidated:${reason}`, issueId);
    return Number(res.changes);
  }

  // ---------- Delegated Child Tasks (R2-03 Verified Delegation Binding & R4-06 Pre-Create Intent) ----------

  /**
   * R4-06: Atomically reserves a pre-creation `'creating'` delegation intent BEFORE calling
   * `POST /api/issues/:id/children`. Returns any existing `'active'` delegation or pending
   * `'creating'` intent (preserving its original deterministic `delegationKey`) so callers
   * reconcile unknown-outcome intents instead of creating duplicate child issues.
   */
  reserveDelegatedChildIntent(
    input: ReserveDelegatedChildIntentInput
  ): ReserveDelegatedChildIntentResult {
    const now = input.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const activeByParticipant = this.getActiveDelegatedChildTask(
        input.rootIssueId,
        input.participantAgentId
      );
      if (activeByParticipant) {
        return { outcome: "existing_active", delegation: activeByParticipant };
      }

      const existingByKey = this.db
        .prepare(
          `SELECT * FROM delegated_child_tasks
           WHERE delegation_key = ?
             AND status IN ('creating', 'active')
           ORDER BY updated_at DESC, id DESC
           LIMIT 1`
        )
        .get(input.delegationKey) as Record<string, unknown> | undefined;
      if (existingByKey) {
        if (
          String(existingByKey.status) === "active" &&
          toNullableString(existingByKey.child_issue_id)
        ) {
          return {
            outcome: "existing_active",
            delegation: mapDelegatedChildTaskRow(existingByKey)
          };
        }
        return {
          outcome: "existing_creating",
          intent: mapDelegatedChildIntentRow(existingByKey)
        };
      }

      const creatingByParticipant = this.getPendingDelegatedChildIntent(
        input.rootIssueId,
        input.participantAgentId
      );
      if (creatingByParticipant) {
        return { outcome: "existing_creating", intent: creatingByParticipant };
      }

      const res = this.db
        .prepare(
          `INSERT INTO delegated_child_tasks (
            root_issue_id, participant_agent_id, child_issue_id,
            delegation_key, thread_id, participant_role,
            company_id, project_id, mode, status, created_at, updated_at
          ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'creating', ?, ?)`
        )
        .run(
          input.rootIssueId,
          input.participantAgentId,
          input.delegationKey,
          input.threadId ?? null,
          input.participantRole ?? null,
          input.companyId,
          input.projectId,
          input.mode,
          now,
          now
        );

      const inserted = this.db
        .prepare("SELECT * FROM delegated_child_tasks WHERE id = ?")
        .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
      return {
        outcome: "reserved",
        intent: mapDelegatedChildIntentRow(inserted)
      };
    });
  }

  /**
   * R4-06: Atomically transitions a pending `'creating'` delegation intent into `'active'`
   * with its confirmed `childIssueId` (or upserts the active binding if no intent row existed).
   */
  confirmDelegatedChildTask(input: ConfirmDelegatedChildTaskInput): DelegatedChildTaskRecord {
    return this.upsertConfirmedDelegatedChildInTx({ ...input, status: "active" });
  }

  getPendingDelegatedChildIntent(
    rootIssueId: string,
    participantAgentId: string
  ): DelegatedChildIntentRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM delegated_child_tasks
         WHERE root_issue_id = ? AND participant_agent_id = ? AND status = 'creating'
         ORDER BY updated_at DESC, id DESC
         LIMIT 1`
      )
      .get(rootIssueId, participantAgentId) as Record<string, unknown> | undefined;
    return row ? mapDelegatedChildIntentRow(row) : null;
  }

  listPendingDelegatedChildIntents(rootIssueId?: string): DelegatedChildIntentRecord[] {
    const rows = (
      rootIssueId !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM delegated_child_tasks
               WHERE root_issue_id = ? AND status = 'creating'
               ORDER BY created_at ASC, id ASC`
            )
            .all(rootIssueId)
        : this.db
            .prepare(
              `SELECT * FROM delegated_child_tasks
               WHERE status = 'creating'
               ORDER BY created_at ASC, id ASC`
            )
            .all()
    ) as Record<string, unknown>[];
    return rows.map(mapDelegatedChildIntentRow);
  }

  /**
   * R4-06: Removes a pending `'creating'` intent ONLY when reconciliation has confirmed no
   * child issue with `delegationKey` exists (never touches active or confirmed child rows).
   */
  clearDelegatedChildIntent(
    rootIssueId: string,
    participantAgentId: string,
    delegationKey: string
  ): boolean {
    const res = this.db
      .prepare(
        `DELETE FROM delegated_child_tasks
         WHERE root_issue_id = ?
           AND participant_agent_id = ?
           AND delegation_key = ?
           AND status = 'creating'
           AND child_issue_id IS NULL`
      )
      .run(rootIssueId, participantAgentId, delegationKey);
    return Number(res.changes) === 1;
  }

  recordDelegatedChildTask(input: RecordDelegatedChildTaskInput): DelegatedChildTaskRecord {
    return this.upsertConfirmedDelegatedChildInTx({
      ...input,
      status: input.status ?? "active"
    });
  }

  private upsertConfirmedDelegatedChildInTx(input: {
    rootIssueId: string;
    participantAgentId: string;
    childIssueId: string;
    delegationKey?: string | null;
    companyId?: string;
    projectId?: string;
    mode?: TaskMode;
    threadId?: string | null;
    participantRole?: BotRole | null;
    status: DelegatedChildTaskStatus;
    nowIso?: string;
  }): DelegatedChildTaskRecord {
    const now = input.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      if (input.status === "active") {
        this.db
          .prepare(
            `UPDATE delegated_child_tasks
             SET status = 'terminated', updated_at = ?
             WHERE root_issue_id = ?
               AND participant_agent_id = ?
               AND child_issue_id IS NOT NULL
               AND child_issue_id != ?
               AND status = 'active'`
          )
          .run(now, input.rootIssueId, input.participantAgentId, input.childIssueId);
      }

      const creatingRow =
        input.status === "active"
          ? ((this.db
              .prepare(
                `SELECT * FROM delegated_child_tasks
                 WHERE root_issue_id = ?
                   AND participant_agent_id = ?
                   AND status = 'creating'
                 ORDER BY (delegation_key = ?) DESC, id DESC
                 LIMIT 1`
              )
              .get(input.rootIssueId, input.participantAgentId, input.delegationKey ?? "") as
              | Record<string, unknown>
              | undefined) ?? undefined)
          : undefined;

      const existingChildRow = this.db
        .prepare(
          `SELECT * FROM delegated_child_tasks
           WHERE root_issue_id = ? AND participant_agent_id = ? AND child_issue_id = ?
           LIMIT 1`
        )
        .get(input.rootIssueId, input.participantAgentId, input.childIssueId) as
        | Record<string, unknown>
        | undefined;

      if (creatingRow && existingChildRow && Number(creatingRow.id) !== Number(existingChildRow.id)) {
        this.db.prepare("DELETE FROM delegated_child_tasks WHERE id = ?").run(Number(creatingRow.id));
      }

      const targetRow = existingChildRow ?? creatingRow;
      const mergedDelegationKey =
        input.delegationKey !== undefined
          ? input.delegationKey
          : toNullableString(creatingRow?.delegation_key ?? existingChildRow?.delegation_key);
      const mergedThreadId =
        input.threadId !== undefined
          ? input.threadId
          : toNullableString(creatingRow?.thread_id ?? existingChildRow?.thread_id);
      const mergedRole =
        input.participantRole !== undefined
          ? input.participantRole
          : toNullableString(creatingRow?.participant_role ?? existingChildRow?.participant_role);
      const mergedCompanyId =
        input.companyId ??
        toNullableString(creatingRow?.company_id ?? existingChildRow?.company_id) ??
        "";
      const mergedProjectId =
        input.projectId ??
        toNullableString(creatingRow?.project_id ?? existingChildRow?.project_id) ??
        "";
      const mergedMode =
        input.mode ??
        ((toNullableString(creatingRow?.mode ?? existingChildRow?.mode) as TaskMode | null) ??
          "discuss");

      if (targetRow) {
        this.db
          .prepare(
            `UPDATE delegated_child_tasks
             SET child_issue_id = ?,
                 delegation_key = ?,
                 thread_id = ?,
                 participant_role = ?,
                 company_id = ?,
                 project_id = ?,
                 mode = ?,
                 status = ?,
                 updated_at = ?
             WHERE id = ?`
          )
          .run(
            input.childIssueId,
            mergedDelegationKey,
            mergedThreadId,
            mergedRole,
            mergedCompanyId,
            mergedProjectId,
            mergedMode,
            input.status,
            now,
            Number(targetRow.id)
          );
      } else {
        this.db
          .prepare(
            `INSERT INTO delegated_child_tasks (
              root_issue_id, participant_agent_id, child_issue_id,
              delegation_key, thread_id, participant_role,
              company_id, project_id, mode, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            input.rootIssueId,
            input.participantAgentId,
            input.childIssueId,
            mergedDelegationKey,
            mergedThreadId,
            mergedRole,
            mergedCompanyId,
            mergedProjectId,
            mergedMode,
            input.status,
            now,
            now
          );
      }

      const row = this.db
        .prepare(
          `SELECT * FROM delegated_child_tasks
           WHERE root_issue_id = ? AND participant_agent_id = ? AND child_issue_id = ?
           LIMIT 1`
        )
        .get(input.rootIssueId, input.participantAgentId, input.childIssueId) as Record<
        string,
        unknown
      >;
      return mapDelegatedChildTaskRow(row);
    });
  }

  getActiveDelegatedChildTask(
    rootIssueId: string,
    participantAgentId: string
  ): DelegatedChildTaskRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM delegated_child_tasks
         WHERE root_issue_id = ?
           AND participant_agent_id = ?
           AND status = 'active'
           AND child_issue_id IS NOT NULL
         ORDER BY updated_at DESC, created_at DESC
         LIMIT 1`
      )
      .get(rootIssueId, participantAgentId) as Record<string, unknown> | undefined;
    return row ? mapDelegatedChildTaskRow(row) : null;
  }

  listDelegatedChildTasks(rootIssueId: string): DelegatedChildTaskRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM delegated_child_tasks
         WHERE root_issue_id = ?
           AND child_issue_id IS NOT NULL
         ORDER BY created_at ASC, participant_agent_id ASC, child_issue_id ASC`
      )
      .all(rootIssueId) as Record<string, unknown>[];
    return rows.map(mapDelegatedChildTaskRow);
  }

  deactivateDelegatedChildTask(
    rootIssueId: string,
    participantAgentId: string,
    childIssueId: string,
    nowIso = new Date().toISOString()
  ): boolean {
    const res = this.db
      .prepare(
        `UPDATE delegated_child_tasks
         SET status = 'terminated', updated_at = ?
         WHERE root_issue_id = ?
           AND participant_agent_id = ?
           AND child_issue_id = ?
           AND status = 'active'`
      )
      .run(nowIso, rootIssueId, participantAgentId, childIssueId);
    return Number(res.changes) === 1;
  }

  // ---------- Discuss Round Dispatches (R2-05 Atomic Round Advance & Per-Recipient Recovery) ----------

  advanceDiscussRoundAndEnqueueDispatches(
    input: AdvanceDiscussRoundInput
  ): AdvanceDiscussRoundResult {
    const now = input.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const existing = this.getThreadBindingByThreadId(input.threadId);
      if (!existing || existing.discussRound !== input.fromRound) {
        return {
          advanced: false,
          dispatches: this.listDiscussRoundDispatchesForRound(input.threadId, input.toRound)
        };
      }

      const nextEvidenceHash =
        input.discussLastEvidenceHash !== undefined
          ? input.discussLastEvidenceHash
          : existing.discussLastEvidenceHash;
      const nextNoNewEvidenceCount =
        input.discussNoNewEvidenceCount !== undefined
          ? input.discussNoNewEvidenceCount
          : existing.discussNoNewEvidenceCount;

      const updateRes = this.db
        .prepare(
          `UPDATE thread_bindings
           SET discuss_round = ?,
               discuss_responded_in_round_json = '[]',
               discuss_last_evidence_hash = ?,
               discuss_no_new_evidence_count = ?,
               updated_at = ?
           WHERE thread_id = ? AND discuss_round = ?`
        )
        .run(
          input.toRound,
          nextEvidenceHash,
          nextNoNewEvidenceCount,
          now,
          input.threadId,
          input.fromRound
        );

      if (Number(updateRes.changes) !== 1) {
        return {
          advanced: false,
          dispatches: this.listDiscussRoundDispatchesForRound(input.threadId, input.toRound)
        };
      }

      const insertStmt = this.db.prepare(
        `INSERT OR IGNORE INTO discuss_round_dispatches (
          thread_id, root_issue_id, round_number, participant_agent_id,
          status, target_issue_id, wakeup_run_id, last_error, attempts,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'pending', NULL, NULL, NULL, 0, ?, ?)`
      );
      const seen = new Set<string>();
      for (const participantAgentId of input.participants) {
        const trimmed = participantAgentId.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        insertStmt.run(input.threadId, input.rootIssueId, input.toRound, trimmed, now, now);
      }

      return {
        advanced: true,
        dispatches: this.listDiscussRoundDispatchesForRound(input.threadId, input.toRound)
      };
    });
  }

  getDiscussRoundDispatch(id: number): DiscussRoundDispatchRecord | null {
    const row = this.db
      .prepare("SELECT * FROM discuss_round_dispatches WHERE id = ?")
      .get(id) as Record<string, unknown> | undefined;
    return row ? mapDiscussRoundDispatchRow(row) : null;
  }

  listPendingDiscussRoundDispatches(threadId?: string): DiscussRoundDispatchRecord[] {
    if (threadId !== undefined) {
      const rows = this.db
        .prepare(
          `SELECT * FROM discuss_round_dispatches
           WHERE thread_id = ? AND status IN ('pending', 'failed')
           ORDER BY round_number ASC, id ASC`
        )
        .all(threadId) as Record<string, unknown>[];
      return rows.map(mapDiscussRoundDispatchRow);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM discuss_round_dispatches
         WHERE status IN ('pending', 'failed')
         ORDER BY round_number ASC, id ASC`
      )
      .all() as Record<string, unknown>[];
    return rows.map(mapDiscussRoundDispatchRow);
  }

  listDiscussRoundDispatchesForRound(
    threadId: string,
    roundNumber: number
  ): DiscussRoundDispatchRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM discuss_round_dispatches
         WHERE thread_id = ? AND round_number = ?
         ORDER BY id ASC`
      )
      .all(threadId, roundNumber) as Record<string, unknown>[];
    return rows.map(mapDiscussRoundDispatchRow);
  }

  updateDiscussRoundDispatchResult(
    id: number,
    patch: UpdateDiscussRoundDispatchPatch
  ): DiscussRoundDispatchRecord | null {
    const now = patch.nowIso ?? new Date().toISOString();
    return this.runInTransaction(() => {
      const existing = this.getDiscussRoundDispatch(id);
      if (!existing) return null;

      const nextTargetIssueId =
        patch.targetIssueId !== undefined ? patch.targetIssueId : existing.targetIssueId;
      const nextWakeupRunId =
        patch.wakeupRunId !== undefined ? patch.wakeupRunId : existing.wakeupRunId;
      const nextLastError =
        patch.lastError !== undefined
          ? patch.lastError
          : patch.status === "failed"
            ? existing.lastError
            : null;
      const nextAttempts = existing.attempts + (patch.incrementAttempts ? 1 : 0);

      this.db
        .prepare(
          `UPDATE discuss_round_dispatches
           SET status = ?,
               target_issue_id = ?,
               wakeup_run_id = ?,
               last_error = ?,
               attempts = ?,
               updated_at = ?
           WHERE id = ?`
        )
        .run(
          patch.status,
          nextTargetIssueId,
          nextWakeupRunId,
          nextLastError,
          nextAttempts,
          now,
          id
        );

      return this.getDiscussRoundDispatch(id);
    });
  }

  // ---------- Audit Log ----------

  lastDisconnectNotice(key: string): number {
    const row = this.db.prepare(
      "SELECT created_at FROM audit_log WHERE action = 'disconnect_notice' AND actor_id = ? ORDER BY id DESC LIMIT 1"
    ).get(key) as { created_at: string } | undefined;
    return row ? Date.parse(row.created_at) : -Infinity;
  }

  appendAuditLog(input: {
    action: string;
    actorType: "human" | "bot" | "system";
    actorId: string;
    issueId?: string | null;
    threadId?: string | null;
    outcome: string;
    detail?: unknown;
    nowIso?: string;
  }): AuditLogRecord {
    const now = input.nowIso ?? new Date().toISOString();
    const sanitized = sanitizeAuditDetail(input.detail ?? {});
    const detailJson = JSON.stringify(sanitized);
    const res = this.db
      .prepare(
        `INSERT INTO audit_log (
          action, actor_type, actor_id, issue_id, thread_id, outcome, detail_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.action,
        input.actorType,
        input.actorId,
        input.issueId ?? null,
        input.threadId ?? null,
        input.outcome,
        detailJson,
        now
      );
    const row = this.db
      .prepare("SELECT * FROM audit_log WHERE id = ?")
      .get(Number(res.lastInsertRowid)) as Record<string, unknown>;
    return mapAuditLogRow(row);
  }

  listAuditLogs(options: { issueId?: string; limit?: number } = {}): AuditLogRecord[] {
    const limit = options.limit ?? 100;
    if (options.issueId) {
      const rows = this.db
        .prepare("SELECT * FROM audit_log WHERE issue_id = ? ORDER BY id ASC LIMIT ?")
        .all(options.issueId, limit) as Record<string, unknown>[];
      return rows.map(mapAuditLogRow);
    }
    const rows = this.db
      .prepare("SELECT * FROM audit_log ORDER BY id ASC LIMIT ?")
      .all(limit) as Record<string, unknown>[];
    return rows.map(mapAuditLogRow);
  }
}

// ---------- Pure Helpers & Row Mappers ----------

function toNullableString(value: unknown): string | null {
  return value === null || value === undefined || value === "" ? null : String(value);
}

function formatScopeMismatchError(reason: string): string {
  const trimmed = reason.trim();
  if (!trimmed) return "scope_mismatch";
  return trimmed.startsWith("scope_mismatch:") || trimmed === "scope_mismatch"
    ? trimmed
    : `scope_mismatch:${trimmed}`;
}

function parseTimestampMs(iso?: string): number {
  if (!iso) return Date.now();
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Date.now();
}

function normalizeIsoTimestamp(iso?: string): string {
  if (!iso) return new Date().toISOString();
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : iso;
}

function compareTimestamps(a: string, b: string): number {
  const aMs = Date.parse(a);
  const bMs = Date.parse(b);
  if (Number.isFinite(aMs) && Number.isFinite(bMs)) {
    return aMs < bMs ? -1 : aMs > bMs ? 1 : 0;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function isTimestampAfter(candidateIso: string, referenceIso: string): boolean {
  return compareTimestamps(candidateIso, referenceIso) > 0;
}

function shouldAdvanceCommentCursor(
  existing: IssueCursorRecord | null,
  nextCommentId: string | null | undefined,
  nextCreatedAt: string | null | undefined
): boolean {
  if (!nextCommentId) return false;
  if (!existing || !existing.lastCommentId) return true;
  if (existing.lastCommentId === nextCommentId) return false;
  if (nextCreatedAt && existing.lastCommentCreatedAt) {
    const cmp = compareTimestamps(nextCreatedAt, existing.lastCommentCreatedAt);
    if (cmp > 0) return true;
    if (cmp < 0) return false;
    return nextCommentId > existing.lastCommentId;
  }
  if (nextCreatedAt && !existing.lastCommentCreatedAt) {
    return true;
  }
  return nextCommentId > existing.lastCommentId;
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function mapThreadBindingRow(row: Record<string, unknown>): ThreadBinding {
  return {
    threadId: String(row.thread_id),
    guildId: String(row.guild_id),
    parentChannelId: String(row.parent_channel_id),
    companyId: String(row.company_id),
    projectAlias: String(row.project_alias),
    projectId: String(row.project_id),
    rootIssueId: String(row.root_issue_id),
    rootIssueIdentifier: toNullableString(row.root_issue_identifier),
    mode: String(row.mode) as TaskMode,
    status: String(row.status) as ThreadBindingStatus,
    developerAgentId: toNullableString(row.developer_agent_id),
    reviewerAgentId: toNullableString(row.reviewer_agent_id),
    candidateBaseSha: toNullableString(row.candidate_base_sha),
    candidateHeadSha: toNullableString(row.candidate_head_sha),
    handoffCommentId: toNullableString(row.handoff_comment_id),
    candidateHandoffAt: toNullableString(row.candidate_handoff_at),
    reviewedHeadSha: toNullableString(row.reviewed_head_sha),
    reviewedDecisionId: toNullableString(row.reviewed_decision_id),
    reviewedStageId: toNullableString(row.reviewed_stage_id),
    reviewedStageAttemptId: toNullableString(row.reviewed_stage_attempt_id),
    reviewedByAgentId: toNullableString(row.reviewed_by_agent_id),
    reviewedEvidenceCommentId: toNullableString(row.reviewed_evidence_comment_id),
    discussRound: Number(row.discuss_round ?? 0),
    discussParticipants: parseStringArray(row.discuss_participants_json),
    discussRespondedInRound: parseStringArray(row.discuss_responded_in_round_json),
    discussLastEvidenceHash: toNullableString(row.discuss_last_evidence_hash),
    discussNoNewEvidenceCount: Number(row.discuss_no_new_evidence_count ?? 0),
    lastInboundDiscordMessageId: toNullableString(row.last_inbound_discord_message_id),
    lastRestScannedDiscordMessageId: toNullableString(row.last_rest_scanned_discord_message_id),
    activeHoldId: toNullableString(row.active_hold_id),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function mapInboundEventRow(row: Record<string, unknown>): InboundEventRecord {
  const createdIssueId = toNullableString(row.created_issue_id);
  const createdThreadId = toNullableString(row.created_thread_id);
  return {
    eventKey: String(row.event_key),
    guildId: String(row.guild_id),
    channelId: String(row.channel_id),
    messageId: String(row.message_id),
    authorDiscordUserId: String(row.author_discord_user_id),
    content: String(row.content),
    contentComplete: Number(row.content_complete) === 1,
    targetKind: String(row.target_kind),
    rootIssueId: toNullableString(row.root_issue_id) ?? createdIssueId,
    threadId: toNullableString(row.thread_id) ?? createdThreadId,
    status: String(row.status) as InboundEventStatus,
    leaseOwner: toNullableString(row.lease_owner),
    leaseExpiresAt: toNullableString(row.lease_expires_at),
    createdIssueId,
    createdThreadId,
    lastError: toNullableString(row.last_error),
    rawMentionsJson: toNullableString(row.raw_mentions_json),
    replyAuthorId: toNullableString(row.reply_author_id),
    interactionPayloadJson: toNullableString(row.interaction_payload_json),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function mapInboundEventLeaseRow(row: Record<string, unknown>): InboundEventLeaseRecord {
  const base = mapInboundEventRow(row);
  const receivedBy = toNullableString(row.received_by_bot);
  const createdIssueId = base.createdIssueId ?? base.rootIssueId;
  const createdThreadId = base.createdThreadId ?? base.threadId;
  return {
    ...base,
    receivedByBot: receivedBy ? (receivedBy as BotRole) : null,
    leaseOwner: base.leaseOwner ?? null,
    leaseExpiresAt: base.leaseExpiresAt ?? null,
    createdIssueId,
    createdThreadId,
    rootIssueId: base.rootIssueId ?? createdIssueId,
    threadId: base.threadId ?? createdThreadId,
    rawMentionsJson: base.rawMentionsJson ?? null,
    replyAuthorId: base.replyAuthorId ?? null,
    interactionPayloadJson: base.interactionPayloadJson ?? null,
    status: base.status as InboundEventLeaseStatus,
    lastError: base.lastError ?? null
  };
}

function mapInboundDeliveryRow(row: Record<string, unknown>): InboundDeliveryRecord {
  return {
    eventKey: String(row.event_key),
    recipientKey: String(row.recipient_key),
    status: String(row.status) as InboundDeliveryStatus,
    resultRef: toNullableString(row.result_ref),
    lastError: toNullableString(row.last_error),
    attempts: Number(row.attempts ?? 0),
    updatedAt: String(row.updated_at)
  };
}

function mapIssueCursorRow(row: Record<string, unknown>): IssueCursorRecord {
  return {
    issueId: String(row.issue_id),
    rootIssueId: String(row.root_issue_id),
    lastCommentId: toNullableString(row.last_comment_id),
    lastCommentCreatedAt: toNullableString(row.last_comment_created_at),
    lastRescanAt: toNullableString(row.last_rescan_at),
    updatedAt: String(row.updated_at)
  };
}

function mapOutboxRow(row: Record<string, unknown>): OutboxDeliveryRecord {
  const issueId = String(row.issue_id);
  return {
    id: Number(row.id),
    issueId,
    sourceIssueId: toNullableString(row.source_issue_id) ?? issueId,
    commentId: String(row.comment_id),
    threadId: String(row.thread_id),
    revision: Number(row.revision),
    chunkIndex: Number(row.chunk_index),
    chunkTotal: Number(row.chunk_total),
    botRole: String(row.bot_role) as BotRole,
    sourceTag: String(row.source_tag) as SourceTag,
    originMarker: String(row.origin_marker),
    payloadText: String(row.payload_text),
    status: String(row.status) as OutboxStatus,
    attempts: Number(row.attempts ?? 0),
    nextRetryAt: toNullableString(row.next_retry_at),
    discordMessageId: toNullableString(row.discord_message_id),
    lastError: toNullableString(row.last_error),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function mapReceiptRow(row: Record<string, unknown>): DeliveryReceiptRecord {
  return {
    outboxId: Number(row.outbox_id),
    botRole: String(row.bot_role) as BotRole,
    threadId: String(row.thread_id),
    discordMessageId: String(row.discord_message_id),
    deliveredAt: String(row.delivered_at),
    retractedAt: toNullableString(row.retracted_at),
    retractionStatus: toNullableString(row.retraction_status)
  };
}

function mapApprovalChallengeRow(row: Record<string, unknown>): ApprovalChallengeDetailRecord {
  return {
    nonce: String(row.nonce),
    discordUserId: String(row.discord_user_id),
    paperclipUserId: String(row.paperclip_user_id),
    issueId: String(row.issue_id),
    threadId: String(row.thread_id),
    stageId: String(row.stage_id),
    stageAttemptId: String(row.stage_attempt_id),
    action: String(row.action) as ApprovalAction,
    candidateSha: String(row.candidate_sha),
    reviewedDecisionId: toNullableString(row.reviewed_decision_id),
    expiresAt: String(row.expires_at),
    consumedAt: toNullableString(row.consumed_at),
    consumedOutcome: toNullableString(row.consumed_outcome),
    discordMessageId: toNullableString(row.discord_message_id),
    createdBySync: Number(row.created_by_sync ?? 0) === 1,
    createdAt: String(row.created_at)
  };
}

function mapAuditLogRow(row: Record<string, unknown>): AuditLogRecord {
  return {
    id: Number(row.id),
    action: String(row.action),
    actorType: String(row.actor_type) as "human" | "bot" | "system",
    actorId: String(row.actor_id),
    issueId: toNullableString(row.issue_id),
    threadId: toNullableString(row.thread_id),
    outcome: String(row.outcome),
    detailJson: String(row.detail_json),
    createdAt: String(row.created_at)
  };
}

function mapDelegatedChildTaskRow(row: Record<string, unknown>): DelegatedChildTaskRecord {
  const role = toNullableString(row.participant_role);
  return {
    rootIssueId: String(row.root_issue_id),
    participantAgentId: String(row.participant_agent_id),
    childIssueId: String(row.child_issue_id),
    companyId: String(row.company_id),
    projectId: String(row.project_id),
    mode: String(row.mode) as TaskMode,
    status: String(row.status) as DelegatedChildTaskStatus,
    delegationKey: toNullableString(row.delegation_key),
    threadId: toNullableString(row.thread_id),
    participantRole: role ? (role as BotRole) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function mapDelegatedChildIntentRow(row: Record<string, unknown>): DelegatedChildIntentRecord {
  const role = toNullableString(row.participant_role);
  return {
    id: Number(row.id),
    rootIssueId: String(row.root_issue_id),
    participantAgentId: String(row.participant_agent_id),
    childIssueId: toNullableString(row.child_issue_id),
    delegationKey: String(row.delegation_key ?? ""),
    threadId: toNullableString(row.thread_id),
    participantRole: role ? (role as BotRole) : null,
    companyId: String(row.company_id),
    projectId: String(row.project_id),
    mode: String(row.mode) as TaskMode,
    status: String(row.status) as DelegatedChildTaskStatus,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}

function mapDiscussRoundDispatchRow(row: Record<string, unknown>): DiscussRoundDispatchRecord {
  return {
    id: Number(row.id),
    threadId: String(row.thread_id),
    rootIssueId: String(row.root_issue_id),
    roundNumber: Number(row.round_number),
    participantAgentId: String(row.participant_agent_id),
    status: String(row.status) as DiscussRoundDispatchStatus,
    targetIssueId: toNullableString(row.target_issue_id),
    wakeupRunId: toNullableString(row.wakeup_run_id),
    lastError: toNullableString(row.last_error),
    attempts: Number(row.attempts ?? 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
