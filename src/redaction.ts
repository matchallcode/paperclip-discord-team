import { createHash } from "node:crypto";
import type { DiscordAllowedMentions, SourceTag } from "./types.js";

export const DISCORD_NO_MENTIONS: DiscordAllowedMentions = Object.freeze({
  parse: Object.freeze([] as const)
});

export const DISCORD_MAX_MESSAGE_LENGTH = 2000;

interface RedactionRule {
  kind: string;
  pattern: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const REDACTION_RULES: readonly RedactionRule[] = [
  {
    kind: "PRIVATE_KEY",
    pattern:
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replace: () => "[REDACTED:PRIVATE_KEY]"
  },
  {
    kind: "DISCORD_TOKEN",
    pattern: /\b[MN][A-Za-z\d]{23,28}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{27,40}\b/g,
    replace: () => "[REDACTED:DISCORD_TOKEN]"
  },
  {
    kind: "PAPERCLIP_TOKEN",
    pattern: /\bpcp_(?:board|agent|pat|key)_[A-Za-z0-9_-]{8,}\b/g,
    replace: () => "[REDACTED:PAPERCLIP_TOKEN]"
  },
  {
    kind: "API_KEY",
    pattern: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}\b/g,
    replace: () => "[REDACTED:API_KEY]"
  },
  {
    kind: "GOOGLE_API_KEY",
    pattern: /\bAIza[0-9A-Za-z_-]{20,}\b/g,
    replace: () => "[REDACTED:API_KEY]"
  },
  {
    kind: "GITHUB_TOKEN",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{16,}\b/g,
    replace: () => "[REDACTED:GITHUB_TOKEN]"
  },
  {
    kind: "AWS_KEY",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
    replace: () => "[REDACTED:AWS_KEY]"
  },
  {
    kind: "SLACK_TOKEN",
    pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
    replace: () => "[REDACTED:SLACK_TOKEN]"
  },
  {
    kind: "AUTH_HEADER",
    pattern: /(\b(?:Authorization\s*:\s*)?(?:Bearer|Bot)\s+)([A-Za-z0-9._~+/=-]{12,})/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED:AUTH_TOKEN]`
  },
  {
    kind: "QUERY_SECRET",
    pattern:
      /([?&](?:token|access_token|refresh_token|api_key|apikey|key|secret|sig|signature|auth|password|passwd)=)([^&#\s]+)/gi,
    replace: (_m, prefix: string) => `${prefix}[REDACTED:QUERY_SECRET]`
  },
  {
    kind: "ENV_SECRET",
    pattern:
      /(\b[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)\s*[=:]\s*["']?)([A-Za-z0-9._~+/=-]{8,})(["']?)/g,
    replace: (_m, prefix: string, _val: string, suffix: string) =>
      `${prefix}[REDACTED:ENV_SECRET]${suffix}`
  }
];

export interface RedactionResult {
  text: string;
  redacted: boolean;
  matchedKinds: string[];
  sourceTag: SourceTag;
}

export function neutralizeMassMentions(input: string): string {
  return input
    .replace(/@(everyone|here)\b/gi, (_m, word: string) => `@\u200b${word}`)
    .replace(/<@&(\d+)>/g, "<@\u200b&$1>");
}

export function redactText(
  input: string,
  options: { isSystemSummary?: boolean } = {}
): RedactionResult {
  let current = input;
  const matchedKinds: string[] = [];

  for (const rule of REDACTION_RULES) {
    let hit = false;
    current = current.replace(rule.pattern, (...args: unknown[]) => {
      hit = true;
      const strArgs = args.filter((a): a is string => typeof a === "string");
      return rule.replace(strArgs[0] ?? "", ...strArgs.slice(1));
    });
    if (hit) {
      matchedKinds.push(rule.kind);
    }
  }

  current = neutralizeMassMentions(current);
  const redacted = matchedKinds.length > 0;
  const sourceTag: SourceTag = options.isSystemSummary
    ? "[系统摘要]"
    : redacted
      ? "[脱敏]"
      : "[原文]";

  return {
    text: current,
    redacted,
    matchedKinds,
    sourceTag
  };
}

export function computeOriginMarker(
  issueId: string,
  commentId: string,
  threadId: string,
  revision: number,
  chunkIndex: number
): string {
  const hash = createHash("sha256")
    .update(`${issueId}|${commentId}|${threadId}|${revision}|${chunkIndex}`)
    .digest("hex")
    .slice(0, 12);
  return `[pdt:${hash}]`;
}

export interface ChunkedPayload {
  chunkIndex: number;
  chunkTotal: number;
  originMarker: string;
  content: string;
}

export function chunkDiscordMessage(params: {
  headerPrefix: string;
  body: string;
  issueId: string;
  commentId: string;
  threadId: string;
  revision: number;
  maxLength?: number;
}): ChunkedPayload[] {
  const maxLength = params.maxLength ?? DISCORD_MAX_MESSAGE_LENGTH;
  const safeBody = params.body.trim().length > 0 ? params.body : "(empty)";

  // Reserve room for header + worst-case pagination indicator "(99/99)" + newline + marker "[pdt:000000000000]"
  const sampleMarker = computeOriginMarker(
    params.issueId,
    params.commentId,
    params.threadId,
    params.revision,
    0
  );
  const paginationReserve = " (99/99)";
  const headerLine = params.headerPrefix.trim();
  const fixedOverhead =
    headerLine.length + paginationReserve.length + 1 + 1 + sampleMarker.length;
  const bodyBudget = Math.max(120, maxLength - fixedOverhead);

  const slices = splitTextByBudget(safeBody, bodyBudget);
  const total = slices.length;

  return slices.map((slice, idx) => {
    const marker = computeOriginMarker(
      params.issueId,
      params.commentId,
      params.threadId,
      params.revision,
      idx
    );
    const pageTag = total > 1 ? ` (${idx + 1}/${total})` : "";
    const composedHeader = `${headerLine}${pageTag}`;
    const footer = `\n${marker}`;
    const maxBodyLen = maxLength - composedHeader.length - 1 - footer.length;
    const boundedSlice = slice.length > maxBodyLen ? slice.slice(0, maxBodyLen) : slice;
    const content = `${composedHeader}\n${boundedSlice}${footer}`;
    return {
      chunkIndex: idx,
      chunkTotal: total,
      originMarker: marker,
      content
    };
  });
}

function splitTextByBudget(text: string, budget: number): string[] {
  if (text.length <= budget) {
    return [text];
  }
  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > budget) {
    const window = remaining.slice(0, budget);
    let splitAt = window.lastIndexOf("\n");
    if (splitAt < Math.floor(budget * 0.4)) {
      splitAt = window.lastIndexOf(" ");
    }
    if (splitAt < Math.floor(budget * 0.4)) {
      splitAt = budget;
    }
    const piece = remaining.slice(0, splitAt).trimEnd();
    chunks.push(piece.length > 0 ? piece : remaining.slice(0, budget));
    remaining = remaining.slice(piece.length > 0 ? splitAt : budget).replace(/^\n+/, "");
  }

  if (remaining.length > 0) {
    chunks.push(remaining);
  }
  return chunks;
}

export function sanitizeAuditDetail(value: unknown): unknown {
  if (typeof value === "string") {
    return redactText(value).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeAuditDetail(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(token|secret|password|authorization|privatekey)/i.test(k)) {
        out[k] = "[REDACTED:KEY]";
      } else {
        out[k] = sanitizeAuditDetail(v);
      }
    }
    return out;
  }
  return value;
}

const MAX_SAFE_INTERNAL_ERROR_LENGTH = 500;

export function formatSafeInternalError(
  err: unknown,
  extraSecrets: readonly string[] = []
): string {
  let raw = err instanceof Error ? err.message : String(err);
  if (err && typeof err === "object" && "detail" in err) {
    const detail = (err as { detail?: unknown }).detail;
    if (typeof detail === "string" && detail.trim().length > 0 && !raw.includes(detail.trim())) {
      raw = `${raw}: ${detail.trim()}`;
    }
  }
  let sanitized = raw
    .replace(/(\/interactions\/[^/]+\/)([^/?#\s"'<>]+)/g, "$1[REDACTED]")
    .replace(/(\/webhooks\/[^/]+\/)([^/?#\s"'<>]+)/g, "$1[REDACTED]");
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      sanitized = sanitized.split(secret).join("[REDACTED_SECRET]");
    }
  }
  sanitized = redactText(sanitized).text.replace(/\s+/g, " ").trim();
  if (sanitized.length > MAX_SAFE_INTERNAL_ERROR_LENGTH) {
    return `${sanitized.slice(0, MAX_SAFE_INTERNAL_ERROR_LENGTH - 15)}...[truncated]`;
  }
  return sanitized || "unknown_error";
}

export function formatPublicBackendError(correlationId: string): string {
  return `[系统摘要] 执行操作时发生后端超时或异常，未能完成请求（关联编号：${correlationId}）。请稍后重试或联系管理员核查审计日志。`;
}
