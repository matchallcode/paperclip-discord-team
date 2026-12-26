import { isBareHttpsOrigin, isBotEnabled } from "./config.js";
import { redactText } from "./redaction.js";
import type { MuseConnectionSnapshot, MuseDetectorEvidence } from "./paperclip-client.js";
import type { StateStore } from "./store.js";
import type {
  AdapterConfig,
  MuseAttestDetectorCleanupInput,
  MuseAttestStopInput,
  MuseBindingSnapshot,
  MuseRevokeResult,
  PaperclipApi
} from "./types.js";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

const FORBIDDEN_CODE_PATTERNS: ReadonlyArray<{ reason: string; pattern: RegExp }> = [
  { reason: "markdown_code_fence", pattern: /```|~~~/ },
  { reason: "redacted_content", pattern: /\[REDACTED[:\]]/i },
  { reason: "discord_reference", pattern: /<(?:@!?|@&|#)\d+>|discord\.com\/channels\//i },
  { reason: "js_ts_source_import", pattern: /^\s*import\s+.*\s+from\s+["'][^"']+["']/m },
  { reason: "code_declaration", pattern: /^\s*(?:export\s+)?(?:async\s+)?(?:function|class|interface)\s+[A-Za-z_]\w*/m },
  { reason: "python_def", pattern: /^\s*def\s+[A-Za-z_]\w*\s*\(/m },
  { reason: "shebang_script", pattern: /^#!\s*\/(?:usr\/bin|bin)\//m },
  { reason: "local_absolute_path", pattern: /(?:^|[\s("'`])(?:\/Users\/|\/home\/|\/etc\/|\/var\/|~\/\.|[A-Za-z]:\\)/ },
  { reason: "env_file_reference", pattern: /(?:^|[\s/"'`])\.env(?:\.[A-Za-z0-9_-]+)?(?=$|[\s"'`])/ }
];

export interface MuseReadinessResult {
  ready: boolean;
  blockingReasons: string[];
  binding: MuseBindingSnapshot | null;
}

export interface MuseBriefValidationResult {
  allowed: boolean;
  sanitizedBrief?: string;
  violations: string[];
}

export function evaluateMuseReadiness(
  config: AdapterConfig,
  binding: MuseBindingSnapshot | null
): MuseReadinessResult {
  const blockingReasons: string[] = [];

  if (!config.muse.enabled) {
    blockingReasons.push("muse_disabled_in_config");
  }
  if (!config.bots.muse || !isBotEnabled(config.bots.muse, "muse")) {
    blockingReasons.push("muse_bot_disabled_or_missing");
  } else if (!config.bots.muse.paperclipAgentId) {
    blockingReasons.push("muse_agent_id_missing");
  }
  if (config.paperclip.deploymentMode !== "authenticated") {
    blockingReasons.push("paperclip_not_in_authenticated_mode");
  }
  if (!config.paperclip.publicBaseUrl || !isBareHttpsOrigin(config.paperclip.publicBaseUrl)) {
    blockingReasons.push("paperclip_public_https_origin_missing_or_invalid");
  }
  if (!config.muse.requireVerifiedReply) {
    blockingReasons.push("require_verified_reply_must_be_true");
  }
  if (config.muse.enableMuseFlag !== true) {
    blockingReasons.push("paperclip_flag_enableMuse_not_confirmed");
  }
  if (config.muse.enableNativeRunnerFlag !== true) {
    blockingReasons.push("paperclip_flag_enableNativeRunner_not_confirmed");
  }

  if (!binding) {
    blockingReasons.push("muse_binding_not_found");
  } else {
    const { publicOrigin } = binding as MuseConnectionSnapshot;
    if (publicOrigin !== undefined && (!publicOrigin || publicOrigin !== config.paperclip.publicBaseUrl?.replace(/\/$/, ""))) {
      blockingReasons.push("muse_public_origin_mismatch");
    }
    if (binding.agentId !== config.bots.muse?.paperclipAgentId) {
      blockingReasons.push("muse_agent_mismatch");
    }
    if (binding.status !== "ready") {
      blockingReasons.push(`muse_binding_status_not_ready:${binding.status}`);
    }
    if (!binding.receiverContactAt) {
      blockingReasons.push("muse_receiver_contact_missing");
    }
    if (!binding.verifiedReplyAt) {
      blockingReasons.push("muse_verified_background_reply_missing");
    }
    if (binding.credentialState !== "active") {
      blockingReasons.push(`muse_credential_not_active:${binding.credentialState ?? "none"}`);
    }
  }

  return {
    ready: blockingReasons.length === 0,
    blockingReasons,
    binding
  };
}

export function validateAndSanitizeMuseBrief(rawBrief: string): MuseBriefValidationResult {
  const violations: string[] = [];
  const trimmed = rawBrief.trim();

  if (trimmed.length === 0) {
    return { allowed: false, violations: ["empty_research_brief"] };
  }

  const redaction = redactText(trimmed);
  if (redaction.redacted) {
    violations.push(`secrets_detected:${redaction.matchedKinds.join(",")}`);
  }

  for (const rule of FORBIDDEN_CODE_PATTERNS) {
    if (rule.pattern.test(trimmed)) {
      violations.push(`forbidden_content:${rule.reason}`);
    }
  }

  if (violations.length > 0) {
    return {
      allowed: false,
      violations
    };
  }

  return {
    allowed: true,
    sanitizedBrief: redaction.text,
    violations: []
  };
}

export class MuseGate {
  private readonly config: AdapterConfig;
  private readonly paperclip: PaperclipApi;
  private readonly store: StateStore;

  constructor(config: AdapterConfig, paperclip: PaperclipApi, store: StateStore) {
    this.config = config;
    this.paperclip = paperclip;
    this.store = store;
  }

  async checkReadiness(companyId: string): Promise<MuseReadinessResult> {
    if (!this.config.muse.enabled || !this.config.bots.muse?.paperclipAgentId) {
      return evaluateMuseReadiness(this.config, null);
    }
    const binding = await this.paperclip.getMuseBinding(
      companyId,
      this.config.bots.muse.paperclipAgentId
    );
    return evaluateMuseReadiness(this.config, binding);
  }

  async prepareDispatch(params: {
    companyId: string;
    brief: string;
    approvedResearchBrief?: boolean;
    actorId: string;
    issueId?: string;
    threadId?: string;
  }): Promise<{
    allowed: boolean;
    sanitizedBrief?: string;
    blockingReasons: string[];
    binding: MuseBindingSnapshot | null;
  }> {
    const readiness = await this.checkReadiness(params.companyId);
    if (params.approvedResearchBrief !== true || !this.config.discord.allowedHumanDiscordUserIds.includes(params.actorId)) {
      readiness.blockingReasons.push("muse_explicit_research_request_required");
    }
    if (readiness.binding && readiness.binding.companyId !== params.companyId) {
      readiness.blockingReasons.push("muse_company_mismatch");
    }
    if (readiness.blockingReasons.length > 0) {
      this.store.appendAuditLog({
        action: "muse_dispatch_blocked",
        actorType: "human",
        actorId: params.actorId,
        issueId: params.issueId ?? null,
        threadId: params.threadId ?? null,
        outcome: "blocked",
        detail: { blockingReasons: readiness.blockingReasons }
      });
      return {
        allowed: false,
        blockingReasons: readiness.blockingReasons,
        binding: readiness.binding
      };
    }

    const briefCheck = validateAndSanitizeMuseBrief(params.brief);
    if (!briefCheck.allowed) {
      this.store.appendAuditLog({
        action: "muse_brief_rejected",
        actorType: "human",
        actorId: params.actorId,
        issueId: params.issueId ?? null,
        threadId: params.threadId ?? null,
        outcome: "rejected",
        detail: { violations: briefCheck.violations }
      });
      return {
        allowed: false,
        blockingReasons: briefCheck.violations,
        binding: readiness.binding
      };
    }

    this.store.appendAuditLog({
      action: "muse_dispatch_approved",
      actorType: "human",
      actorId: params.actorId,
      issueId: params.issueId ?? null,
      threadId: params.threadId ?? null,
      outcome: "allowed",
      detail: {
        bindingId: readiness.binding?.bindingId ?? null,
        verifiedReplyAt: readiness.binding?.verifiedReplyAt ?? null
      }
    });

    return {
      allowed: true,
      sanitizedBrief: briefCheck.sanitizedBrief,
      blockingReasons: [],
      binding: readiness.binding
    };
  }

  async revokeBinding(params: {
    companyId: string;
    agentId: string;
    actorId: string;
    reason?: string;
  }): Promise<MuseRevokeResult> {
    const rawResult = await this.paperclip.revokeMuseBinding(
      params.companyId,
      params.agentId,
      params.reason
    );

    // Strictly enforce A08 invariant: Paperclip credential revocation never proves remote Muse stopped
    const result: MuseRevokeResult = {
      ...rawResult,
      externalStopConfirmed: false
    };

    this.store.appendAuditLog({
      action: "muse_binding_revoked",
      actorType: "human",
      actorId: params.actorId,
      outcome: "revoked_external_stop_unconfirmed",
      detail: {
        companyId: params.companyId,
        agentId: params.agentId,
        bindingId: result.bindingId ?? null,
        revision: result.revision ?? null,
        externalStopConfirmed: false,
        cancelledRunIds: result.cancelledRunIds ?? [],
        nextRequiredSteps: ["attest-stop", "attest-detector-cleanup"]
      }
    });

    return result;
  }

  async attestStop(
    input: MuseAttestStopInput & { actorId: string; workerStopped?: true }
  ): Promise<MuseBindingSnapshot> {
    if (!input.stopBoundary.trim()) {
      throw new Error("stopBoundary is required for Muse stop attestation");
    }
    const payload = {
      workerStopped: input.workerStopped,
      companyId: input.companyId,
      agentId: input.agentId,
      stopBoundary: input.stopBoundary,
      expectedRevision: input.expectedRevision,
      note: input.note
    };
    const snapshot = await this.paperclip.attestMuseStop(payload);

    this.store.appendAuditLog({
      action: "muse_stop_attested",
      actorType: "human",
      actorId: input.actorId,
      outcome: "attested",
      detail: {
        companyId: input.companyId,
        agentId: input.agentId,
        structuredBoundary: input.stopBoundary.trim().startsWith("{"),
        expectedRevision: input.expectedRevision,
        newRevision: snapshot.revision ?? null
      }
    });

    return snapshot;
  }

  async attestDetectorCleanup(
    input: MuseAttestDetectorCleanupInput & { actorId: string; evidence?: MuseDetectorEvidence }
  ): Promise<MuseBindingSnapshot> {
    if (!SHA256_HEX_RE.test(input.observationSha256)) {
      throw new Error("observationSha256 must be a valid 64-character hex SHA-256 digest");
    }
    const payload = {
      evidence: input.evidence,
      companyId: input.companyId,
      agentId: input.agentId,
      observationSha256: input.observationSha256.toLowerCase(),
      expectedRevision: input.expectedRevision,
      note: input.note
    };
    const snapshot = await this.paperclip.attestMuseDetectorCleanup(payload);

    this.store.appendAuditLog({
      action: "muse_detector_cleanup_attested",
      actorType: "human",
      actorId: input.actorId,
      outcome: "attested",
      detail: {
        companyId: input.companyId,
        agentId: input.agentId,
        observationSha256: input.observationSha256.toLowerCase(),
        expectedRevision: input.expectedRevision,
        newRevision: snapshot.revision ?? null
      }
    });

    return snapshot;
  }
}
