import { readFileSync } from "node:fs";
import type {
  AdapterConfig,
  BotConfig,
  BotRole,
  ProjectConfig,
  SelfCheckResult
} from "./types.js";

const SNOWFLAKE_RE = /^\d{17,20}$/;
const SAFE_ALIAS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const ALL_BOT_ROLES: readonly BotRole[] = ["paperclip", "codex", "antigravity", "muse", "claw", "dot", "dot2", "grok", "qwen"];

export class ConfigValidationError extends Error {
  public readonly errors: string[];

  constructor(errors: string[]) {
    super(`Invalid configuration:\n- ${errors.join("\n- ")}`);
    this.name = "ConfigValidationError";
    this.errors = errors;
  }
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isBareHttpsOrigin(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    if (parsed.search || parsed.hash) return false;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return false;
    if (LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return false;
    return true;
  } catch {
    return false;
  }
}

export function isSafeAlias(value: string): boolean {
  if (!SAFE_ALIAS_RE.test(value)) return false;
  if (value.includes("..")) return false;
  return true;
}

export function isBotEnabled(bot: BotConfig | undefined, role: BotRole): boolean {
  if (!bot) return false;
  if (role === "paperclip") return bot.enabled !== false;
  if (role === "muse") return bot.enabled === true;
  return bot.enabled !== false;
}

export function getConfiguredBots(config: AdapterConfig): BotConfig[] {
  const result: BotConfig[] = [];
  for (const role of ALL_BOT_ROLES) {
    const bot = config.bots[role];
    if (bot) result.push(bot);
  }
  return result;
}

export function getEnabledBots(config: AdapterConfig): BotConfig[] {
  const result: BotConfig[] = [];
  for (const role of ALL_BOT_ROLES) {
    const bot = config.bots[role];
    if (bot && isBotEnabled(bot, role)) {
      result.push(bot);
    }
  }
  return result;
}

export function findBotByRole(config: AdapterConfig, role: BotRole): BotConfig | undefined {
  return config.bots[role];
}

export function findBotByAgentId(config: AdapterConfig, agentId: string): BotConfig | undefined {
  return getConfiguredBots(config).find((b) => b.paperclipAgentId === agentId);
}

export function findBotByUserId(config: AdapterConfig, botUserId: string): BotConfig | undefined {
  return getConfiguredBots(config).find((b) => b.botUserId === botUserId);
}

export interface ValidateConfigOptions {
  env?: Record<string, string | undefined>;
}

export interface ValidationOutcome {
  ok: boolean;
  errors: string[];
  warnings: string[];
  missingEnvVars: string[];
  enabledBots: BotRole[];
}

export function validateConfigDetailed(
  raw: unknown,
  options: ValidateConfigOptions = {}
): ValidationOutcome {
  const errors: string[] = [];
  const warnings: string[] = [];
  const missingEnvVars: string[] = [];
  const enabledBots: BotRole[] = [];

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      errors: ["Config root must be a JSON object"],
      warnings,
      missingEnvVars,
      enabledBots
    };
  }

  const cfg = raw as Partial<AdapterConfig>;

  // 1. Paperclip connection
  if (!cfg.paperclip || typeof cfg.paperclip !== "object") {
    errors.push("paperclip section is required");
  } else {
    const p = cfg.paperclip;
    if (typeof p.baseUrl !== "string" || p.baseUrl.trim() === "") {
      errors.push("paperclip.baseUrl must be a non-empty URL string");
    } else {
      let validUrl = false;
      try {
        const parsed = new URL(p.baseUrl);
        validUrl = parsed.protocol === "http:" || parsed.protocol === "https:";
      } catch {
        validUrl = false;
      }
      if (!validUrl) {
        errors.push("paperclip.baseUrl must be a valid http(s) URL");
      } else if (!p.allowNonLoopbackForTest && !isLoopbackUrl(p.baseUrl)) {
        errors.push(
          "paperclip.baseUrl must target a loopback host (127.0.0.1, localhost, or [::1]) unless allowNonLoopbackForTest is true"
        );
      }
    }

    if (typeof p.boardTokenEnv !== "string" || !ENV_NAME_RE.test(p.boardTokenEnv)) {
      errors.push("paperclip.boardTokenEnv must be a valid environment variable name");
    }

    if (
      p.deploymentMode !== undefined &&
      p.deploymentMode !== "local_trusted" &&
      p.deploymentMode !== "authenticated"
    ) {
      errors.push('paperclip.deploymentMode must be "local_trusted" or "authenticated"');
    }

    if (p.publicBaseUrl !== undefined && p.publicBaseUrl !== null && p.publicBaseUrl !== "") {
      if (typeof p.publicBaseUrl !== "string" || !isBareHttpsOrigin(p.publicBaseUrl)) {
        errors.push(
          "paperclip.publicBaseUrl must be a bare public https:// origin (no path, query, fragment, userinfo, or loopback)"
        );
      }
    }
  }

  // 2. Discord guild, channel & human allowlist
  if (!cfg.discord || typeof cfg.discord !== "object") {
    errors.push("discord section is required");
  } else {
    const d = cfg.discord;
    if (typeof d.guildId !== "string" || !SNOWFLAKE_RE.test(d.guildId)) {
      errors.push("discord.guildId must be a 17-20 digit Discord snowflake string");
    }
    if (typeof d.parentChannelId !== "string" || !SNOWFLAKE_RE.test(d.parentChannelId)) {
      errors.push("discord.parentChannelId must be a 17-20 digit Discord snowflake string");
    }
    if (!Array.isArray(d.allowedHumanDiscordUserIds) || d.allowedHumanDiscordUserIds.length === 0) {
      errors.push("discord.allowedHumanDiscordUserIds must be a non-empty array of Discord user IDs");
    } else {
      const seenHumans = new Set<string>();
      for (const uid of d.allowedHumanDiscordUserIds) {
        if (typeof uid !== "string" || !SNOWFLAKE_RE.test(uid)) {
          errors.push(`discord.allowedHumanDiscordUserIds contains invalid snowflake: ${String(uid)}`);
        } else if (seenHumans.has(uid)) {
          errors.push(`discord.allowedHumanDiscordUserIds contains duplicate user ID: ${uid}`);
        } else {
          seenHumans.add(uid);
        }
      }

      if (d.humanUserMap !== undefined) {
        if (typeof d.humanUserMap !== "object" || d.humanUserMap === null || Array.isArray(d.humanUserMap)) {
          errors.push("discord.humanUserMap must be an object keyed by Discord user ID");
        } else {
          const seenPaperclipUsers = new Set<string>();
          for (const [discordUserId, mapping] of Object.entries(d.humanUserMap)) {
            if (!SNOWFLAKE_RE.test(discordUserId)) {
              errors.push(`discord.humanUserMap key is not a valid snowflake: ${discordUserId}`);
            }
            if (!seenHumans.has(discordUserId)) {
              warnings.push(
                `discord.humanUserMap contains user ${discordUserId} who is not in allowedHumanDiscordUserIds`
              );
            }
            if (!mapping || typeof mapping !== "object") {
              errors.push(`discord.humanUserMap.${discordUserId} must be an object`);
              continue;
            }
            if (typeof mapping.paperclipUserId !== "string" || mapping.paperclipUserId.trim() === "") {
              errors.push(`discord.humanUserMap.${discordUserId}.paperclipUserId must be non-empty`);
            } else if (seenPaperclipUsers.has(mapping.paperclipUserId)) {
              errors.push(
                `discord.humanUserMap maps duplicate paperclipUserId: ${mapping.paperclipUserId}`
              );
            } else {
              seenPaperclipUsers.add(mapping.paperclipUserId);
            }
            if (mapping.personalTokenEnv !== undefined && mapping.personalTokenEnv !== "") {
              if (typeof mapping.personalTokenEnv !== "string" || !ENV_NAME_RE.test(mapping.personalTokenEnv)) {
                errors.push(
                  `discord.humanUserMap.${discordUserId}.personalTokenEnv must be a valid env var name`
                );
              }
            }
          }
        }
      }
    }
  }

  // 3. Four Independent Bots validation
  const seenAppIds = new Map<string, BotRole>();
  const seenBotUserIds = new Map<string, BotRole>();
  const seenTokenEnvs = new Map<string, BotRole>();
  const seenAgentIds = new Map<string, BotRole>();
  const configuredAgentIds = new Set<string>();
  let anyMessageContentReader = false;

  if (!cfg.bots || typeof cfg.bots !== "object") {
    errors.push("bots section is required");
  } else {
    const requiredRoles: BotRole[] = ["paperclip", "codex", "antigravity"];
    for (const reqRole of requiredRoles) {
      if (!cfg.bots[reqRole]) {
        errors.push(`bots.${reqRole} is required`);
      }
    }

    for (const role of ALL_BOT_ROLES) {
      const bot = cfg.bots[role];
      if (!bot) continue;

      if (bot.role !== role) {
        errors.push(`bots.${role}.role must equal "${role}"`);
      }

      const enabled = isBotEnabled(bot, role);
      if (role === "paperclip" && bot.enabled === false) {
        errors.push("bots.paperclip must remain enabled (sole manager bot)");
      }
      if (enabled) {
        enabledBots.push(role);
        if (bot.hasMessageContentIntent === true) {
          anyMessageContentReader = true;
        }
      }

      if (typeof bot.applicationId !== "string" || !SNOWFLAKE_RE.test(bot.applicationId)) {
        errors.push(`bots.${role}.applicationId must be a 17-20 digit snowflake string`);
      } else if (seenAppIds.has(bot.applicationId)) {
        errors.push(
          `Duplicate Discord applicationId across bots.${seenAppIds.get(bot.applicationId)} and bots.${role}`
        );
      } else {
        seenAppIds.set(bot.applicationId, role);
      }

      if (typeof bot.botUserId !== "string" || !SNOWFLAKE_RE.test(bot.botUserId)) {
        errors.push(`bots.${role}.botUserId must be a 17-20 digit snowflake string`);
      } else if (seenBotUserIds.has(bot.botUserId)) {
        errors.push(
          `Duplicate Discord botUserId across bots.${seenBotUserIds.get(bot.botUserId)} and bots.${role}`
        );
      } else {
        seenBotUserIds.set(bot.botUserId, role);
      }

      if (typeof bot.tokenEnv !== "string" || !ENV_NAME_RE.test(bot.tokenEnv)) {
        errors.push(`bots.${role}.tokenEnv must be a valid environment variable name`);
      } else if (seenTokenEnvs.has(bot.tokenEnv)) {
        errors.push(
          `Duplicate tokenEnv (${bot.tokenEnv}) across bots.${seenTokenEnvs.get(bot.tokenEnv)} and bots.${role}`
        );
      } else {
        seenTokenEnvs.set(bot.tokenEnv, role);
      }

      if (role === "paperclip") {
        if (bot.paperclipAgentId !== undefined && bot.paperclipAgentId !== "") {
          if (seenAgentIds.has(bot.paperclipAgentId)) {
            errors.push(`Duplicate paperclipAgentId on bots.paperclip`);
          } else {
            seenAgentIds.set(bot.paperclipAgentId, role);
          }
        }
      } else if (role === "claw" || role === "dot" || role === "dot2" || role === "grok" || role === "qwen") {
        // Independent discussion transports. Never bind these to a local board agent.
        if (bot.paperclipAgentId !== undefined)
          errors.push(`bots.${role} cannot bind to a local agent`);
      } else {
        if (enabled && (typeof bot.paperclipAgentId !== "string" || bot.paperclipAgentId.trim() === "")) {
          errors.push(`bots.${role}.paperclipAgentId is required when bots.${role} is enabled`);
        }
        if (typeof bot.paperclipAgentId === "string" && bot.paperclipAgentId.trim() !== "") {
          if (seenAgentIds.has(bot.paperclipAgentId)) {
            errors.push(
              `Duplicate paperclipAgentId across bots.${seenAgentIds.get(bot.paperclipAgentId)} and bots.${role}`
            );
          } else {
            seenAgentIds.set(bot.paperclipAgentId, role);
            configuredAgentIds.add(bot.paperclipAgentId);
          }
        }
      }
    }

    if (!anyMessageContentReader) {
      warnings.push(
        "No enabled bot declares hasMessageContentIntent=true; free-text Discord thread replies will require /note fallback"
      );
    }
  }

  // 4. Muse gate validation
  if (!cfg.muse || typeof cfg.muse !== "object") {
    errors.push("muse section is required");
  } else {
    if (typeof cfg.muse.enabled !== "boolean") {
      errors.push("muse.enabled must be a boolean");
    }
    if (typeof cfg.muse.requireVerifiedReply !== "boolean") {
      errors.push("muse.requireVerifiedReply must be a boolean");
    }
    if (cfg.muse.enabled) {
      if (!cfg.muse.requireVerifiedReply) {
        errors.push("muse.requireVerifiedReply must be true whenever muse.enabled is true (A08)");
      }
      if (!cfg.paperclip?.publicBaseUrl || !isBareHttpsOrigin(cfg.paperclip.publicBaseUrl)) {
        errors.push(
          "muse.enabled requires a bare public HTTPS paperclip.publicBaseUrl origin (A08)"
        );
      }
      if (cfg.paperclip?.deploymentMode !== "authenticated") {
        errors.push('muse.enabled requires paperclip.deploymentMode === "authenticated" (A08)');
      }
      if (!cfg.bots?.muse || cfg.bots.muse.enabled !== true) {
        errors.push("muse.enabled requires bots.muse with enabled: true and its own independent bot credentials");
      }
    }
  }

  // 5. Projects allowlist validation
  if (!cfg.projects || typeof cfg.projects !== "object" || Array.isArray(cfg.projects)) {
    errors.push("projects section must be a non-empty object");
  } else {
    const entries = Object.entries(cfg.projects);
    if (entries.length === 0) {
      errors.push("projects must define at least one project alias");
    }
    for (const [alias, proj] of entries) {
      validateProjectConfig(alias, proj, configuredAgentIds, errors);
    }
  }

  // 6. Reliability validation
  if (!cfg.reliability || typeof cfg.reliability !== "object") {
    errors.push("reliability section is required");
  } else {
    const r = cfg.reliability;
    if (r.idleDiscussionRescan !== undefined && typeof r.idleDiscussionRescan !== "boolean") {
      errors.push("reliability.idleDiscussionRescan must be boolean");
    }
    if (!Number.isInteger(r.pollIntervalMs) || r.pollIntervalMs < 100) {
      errors.push("reliability.pollIntervalMs must be an integer >= 100");
    }
    if (!Number.isInteger(r.rescanWindowSize) || r.rescanWindowSize < 1 || r.rescanWindowSize > 500) {
      errors.push("reliability.rescanWindowSize must be an integer between 1 and 500");
    }
    if (!Number.isInteger(r.maxConcurrentTasks) || r.maxConcurrentTasks < 1 || r.maxConcurrentTasks > 32) {
      errors.push("reliability.maxConcurrentTasks must be an integer between 1 and 32");
    }
    if (!Number.isInteger(r.approvalTtlSeconds) || r.approvalTtlSeconds < 30 || r.approvalTtlSeconds > 86400) {
      errors.push("reliability.approvalTtlSeconds must be an integer between 30 and 86400");
    }
    if (!Number.isInteger(r.maxDiscussRounds) || r.maxDiscussRounds < 1 || r.maxDiscussRounds > 2) {
      errors.push("reliability.maxDiscussRounds must be 1 or 2");
    }
    if (
      r.maxSubtaskDepth !== undefined &&
      (!Number.isInteger(r.maxSubtaskDepth) || r.maxSubtaskDepth < 1 || r.maxSubtaskDepth > 5)
    ) {
      errors.push("reliability.maxSubtaskDepth must be an integer between 1 and 5");
    }
    if (typeof r.stateDbPath !== "string" || r.stateDbPath.trim() === "") {
      errors.push("reliability.stateDbPath must be a non-empty path or :memory:");
    }
  }

  // 7. Environment secret presence & uniqueness check (NEVER emit secret values!)
  if (options.env) {
    const env = options.env;
    const boardEnv = cfg.paperclip?.boardTokenEnv;
    const boardToken = boardEnv ? env[boardEnv]?.trim() : undefined;
    if (boardEnv && !boardToken) {
      missingEnvVars.push(boardEnv);
      errors.push(`Missing required environment variable: ${boardEnv}`);
    }

    const tokenValueOwners = new Map<string, string>();
    if (boardToken && boardEnv) {
      tokenValueOwners.set(boardToken, `paperclip.${boardEnv}`);
    }

    if (cfg.bots) {
      for (const role of ALL_BOT_ROLES) {
        const bot = cfg.bots[role];
        if (!bot || !isBotEnabled(bot, role)) continue;
        const val = env[bot.tokenEnv]?.trim();
        if (!val) {
          missingEnvVars.push(bot.tokenEnv);
          errors.push(`Missing required environment variable for bots.${role}: ${bot.tokenEnv}`);
          continue;
        }
        const existingOwner = tokenValueOwners.get(val);
        if (existingOwner) {
          errors.push(
            `Duplicate secret value detected between ${existingOwner} and bots.${role} (${bot.tokenEnv}); shared tokens are forbidden`
          );
        } else {
          tokenValueOwners.set(val, `bots.${role} (${bot.tokenEnv})`);
        }
      }
    }

    if (cfg.discord?.humanUserMap) {
      for (const [discordUserId, mapping] of Object.entries(cfg.discord.humanUserMap)) {
        if (!mapping?.personalTokenEnv) continue;
        const val = env[mapping.personalTokenEnv]?.trim();
        if (!val) {
          warnings.push(
            `Optional human personal token env ${mapping.personalTokenEnv} is unset for Discord user ${discordUserId}; executionPolicy approvals will degrade safely to authenticated Paperclip UI/API guidance`
          );
          continue;
        }
        const existingOwner = tokenValueOwners.get(val);
        if (existingOwner) {
          errors.push(
            `Human personalTokenEnv ${mapping.personalTokenEnv} reuses token from ${existingOwner}; admin/bot impersonation is forbidden`
          );
        } else {
          tokenValueOwners.set(val, `humanUserMap.${discordUserId} (${mapping.personalTokenEnv})`);
        }
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    missingEnvVars,
    enabledBots
  };
}

function validateProjectConfig(
  alias: string,
  proj: ProjectConfig | undefined,
  configuredAgentIds: Set<string>,
  errors: string[]
): void {
  if (!isSafeAlias(alias)) {
    errors.push(`projects.${alias} alias is invalid (must match safe identifier, no paths/URLs/commands)`);
  }
  if (!proj || typeof proj !== "object") {
    errors.push(`projects.${alias} must be an object`);
    return;
  }
  if (typeof proj.companyId !== "string" || proj.companyId.trim() === "") {
    errors.push(`projects.${alias}.companyId must be a non-empty string`);
  }
  if (typeof proj.projectId !== "string" || proj.projectId.trim() === "") {
    errors.push(`projects.${alias}.projectId must be a non-empty string`);
  }
  if (proj.separateDiscussionTasks !== undefined && typeof proj.separateDiscussionTasks !== "boolean") {
    errors.push(`projects.${alias}.separateDiscussionTasks must be boolean`);
  }
  if (typeof proj.repoAlias !== "string" || !isSafeAlias(proj.repoAlias)) {
    errors.push(
      `projects.${alias}.repoAlias must be a safe repository alias (no slashes, "..", URLs, or commands)`
    );
  }
  if (!Array.isArray(proj.allowedAgentIds) || proj.allowedAgentIds.length === 0) {
    errors.push(`projects.${alias}.allowedAgentIds must be a non-empty array`);
  } else {
    const allowedSet = new Set<string>();
    for (const agentId of proj.allowedAgentIds) {
      if (typeof agentId !== "string" || agentId.trim() === "") {
        errors.push(`projects.${alias}.allowedAgentIds contains empty agentId`);
      } else {
        allowedSet.add(agentId);
        if (configuredAgentIds.size > 0 && !configuredAgentIds.has(agentId)) {
          errors.push(
            `projects.${alias}.allowedAgentIds references agentId ${agentId} that is not bound to any configured agent bot`
          );
        }
      }
    }
    if (!allowedSet.has(proj.defaultDeveloperAgentId)) {
      errors.push(`projects.${alias}.defaultDeveloperAgentId must be in allowedAgentIds`);
    }
    if (!allowedSet.has(proj.defaultReviewerAgentId)) {
      errors.push(`projects.${alias}.defaultReviewerAgentId must be in allowedAgentIds`);
    }
    if (
      proj.defaultDeveloperAgentId &&
      proj.defaultReviewerAgentId &&
      proj.defaultDeveloperAgentId === proj.defaultReviewerAgentId
    ) {
      errors.push(
        `projects.${alias}.defaultDeveloperAgentId and defaultReviewerAgentId must be distinct agents`
      );
    }
  }
}

export function validateConfig(
  raw: unknown,
  options: ValidateConfigOptions = {}
): AdapterConfig {
  const outcome = validateConfigDetailed(raw, options);
  if (!outcome.ok) {
    throw new ConfigValidationError(outcome.errors);
  }
  return raw as AdapterConfig;
}

export function loadConfig(
  configPath: string,
  options: ValidateConfigOptions = {}
): AdapterConfig {
  const content = readFileSync(configPath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new ConfigValidationError([
      `Failed to parse JSON config file: ${err instanceof Error ? err.message : String(err)}`
    ]);
  }
  return validateConfig(parsed, options);
}

export function selfCheckConfig(
  configOrPath: string | unknown,
  env: Record<string, string | undefined> = process.env
): SelfCheckResult {
  let raw: unknown;
  if (typeof configOrPath === "string") {
    try {
      raw = JSON.parse(readFileSync(configOrPath, "utf8"));
    } catch (err) {
      return {
        ok: false,
        errors: [
          `Failed to load config file: ${err instanceof Error ? err.message : String(err)}`
        ],
        warnings: [],
        missingEnvVars: [],
        enabledBots: [],
        museEnabled: false
      };
    }
  } else {
    raw = configOrPath;
  }

  const outcome = validateConfigDetailed(raw, { env });
  const museEnabled =
    typeof raw === "object" &&
    raw !== null &&
    "muse" in raw &&
    typeof (raw as { muse?: { enabled?: unknown } }).muse?.enabled === "boolean"
      ? Boolean((raw as { muse: { enabled: boolean } }).muse.enabled)
      : false;

  return {
    ok: outcome.ok,
    errors: outcome.errors,
    warnings: outcome.warnings,
    missingEnvVars: outcome.missingEnvVars,
    enabledBots: outcome.enabledBots,
    museEnabled
  };
}
