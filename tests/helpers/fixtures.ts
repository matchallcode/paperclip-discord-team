import type { AdapterConfig, BotRole } from "../../src/types.js";

export const TEST_IDS = {
  guildId: "1000000000000000001",
  otherGuildId: "1000000000000000999",
  parentChannelId: "2000000000000000001",
  otherChannelId: "2000000000000000999",
  ownerDiscordUserId: "3000000000000000001",
  secondHumanDiscordUserId: "3000000000000000002",
  guestDiscordUserId: "3000000000000000999",
  ownerPaperclipUserId: "00000000-0000-4000-8000-000000000001",
  secondPaperclipUserId: "00000000-0000-4000-8000-000000000002",
  companyId: "00000000-0000-4000-8000-000000000201",
  otherCompanyId: "00000000-0000-4000-8000-000000000299",
  projectId: "00000000-0000-4000-8000-000000000301",
  otherProjectId: "00000000-0000-4000-8000-000000000399",
  bots: {
    paperclip: {
      appId: "4000000000000000001",
      userId: "5000000000000000001",
      tokenEnv: "DISCORD_BOT_TOKEN_PAPERCLIP",
      token: "dummy-paperclip-bot-token-001"
    },
    codex: {
      appId: "4000000000000000002",
      userId: "5000000000000000002",
      tokenEnv: "DISCORD_BOT_TOKEN_CODEX",
      token: "dummy-codex-bot-token-002",
      agentId: "00000000-0000-4000-8000-000000000102"
    },
    antigravity: {
      appId: "4000000000000000003",
      userId: "5000000000000000003",
      tokenEnv: "DISCORD_BOT_TOKEN_ANTIGRAVITY",
      token: "dummy-antigravity-bot-token-003",
      agentId: "00000000-0000-4000-8000-000000000103"
    },
    muse: {
      appId: "4000000000000000004",
      userId: "5000000000000000004",
      tokenEnv: "DISCORD_BOT_TOKEN_MUSE",
      token: "dummy-muse-bot-token-004",
      agentId: "00000000-0000-4000-8000-000000000104"
    }
  },
  boardToken: "dummy-paperclip-board-token-001",
  humanOwnerPersonalToken: "dummy-human-owner-personal-token-001",
  roleId: "6000000000000000001",
  webhookId: "7000000000000000001"
} as const;

export interface CreateTestConfigOverrides {
  stateDbPath?: string;
  museEnabled?: boolean;
  includeMuseInProject?: boolean;
  deploymentMode?: "local_trusted" | "authenticated";
  publicBaseUrl?: string | null;
  enableMuseFlag?: boolean;
  enableNativeRunnerFlag?: boolean;
  requireVerifiedReply?: boolean;
  maxDiscussRounds?: number;
  maxSubtaskDepth?: number;
  approvalTtlSeconds?: number;
  maxRetryAttempts?: number;
  rescanEveryNTicks?: number;
  includeHumanUserMap?: boolean;
  paperclipHasMessageContentIntent?: boolean;
}

export function createTestConfig(overrides: CreateTestConfigOverrides = {}): AdapterConfig {
  const museEnabled = overrides.museEnabled ?? false;
  const includeMuseInProject = overrides.includeMuseInProject ?? museEnabled;

  const allowedAgentIds = [
    TEST_IDS.bots.antigravity.agentId,
    TEST_IDS.bots.codex.agentId,
    ...(includeMuseInProject ? [TEST_IDS.bots.muse.agentId] : [])
  ];

  const includeHumanMap = overrides.includeHumanUserMap ?? true;

  return {
    paperclip: {
      baseUrl: "http://127.0.0.1:3100",
      boardTokenEnv: "PAPERCLIP_BOARD_TOKEN",
      publicBaseUrl:
        overrides.publicBaseUrl !== undefined
          ? overrides.publicBaseUrl
          : museEnabled
            ? "https://paperclip.example.com"
            : null,
      deploymentMode: overrides.deploymentMode ?? (museEnabled ? "authenticated" : "local_trusted")
    },
    discord: {
      guildId: TEST_IDS.guildId,
      parentChannelId: TEST_IDS.parentChannelId,
      allowedHumanDiscordUserIds: [TEST_IDS.ownerDiscordUserId],
      humanUserMap: includeHumanMap
        ? {
            [TEST_IDS.ownerDiscordUserId]: {
              paperclipUserId: TEST_IDS.ownerPaperclipUserId,
              displayName: "Owner",
              personalTokenEnv: "PAPERCLIP_HUMAN_OWNER_TOKEN"
            }
          }
        : undefined
    },
    bots: {
      paperclip: {
        role: "paperclip",
        displayName: "Paperclip",
        applicationId: TEST_IDS.bots.paperclip.appId,
        botUserId: TEST_IDS.bots.paperclip.userId,
        tokenEnv: TEST_IDS.bots.paperclip.tokenEnv,
        enabled: true,
        hasMessageContentIntent: overrides.paperclipHasMessageContentIntent ?? true
      },
      codex: {
        role: "codex",
        displayName: "Codex",
        applicationId: TEST_IDS.bots.codex.appId,
        botUserId: TEST_IDS.bots.codex.userId,
        tokenEnv: TEST_IDS.bots.codex.tokenEnv,
        paperclipAgentId: TEST_IDS.bots.codex.agentId,
        enabled: true,
        hasMessageContentIntent: false
      },
      antigravity: {
        role: "antigravity",
        displayName: "Antigravity",
        applicationId: TEST_IDS.bots.antigravity.appId,
        botUserId: TEST_IDS.bots.antigravity.userId,
        tokenEnv: TEST_IDS.bots.antigravity.tokenEnv,
        paperclipAgentId: TEST_IDS.bots.antigravity.agentId,
        enabled: true,
        hasMessageContentIntent: false
      },
      muse: {
        role: "muse",
        displayName: "Muse",
        applicationId: TEST_IDS.bots.muse.appId,
        botUserId: TEST_IDS.bots.muse.userId,
        tokenEnv: TEST_IDS.bots.muse.tokenEnv,
        paperclipAgentId: TEST_IDS.bots.muse.agentId,
        enabled: museEnabled,
        hasMessageContentIntent: false
      }
    },
    projects: {
      demo: {
        companyId: TEST_IDS.companyId,
        projectId: TEST_IDS.projectId,
        repoAlias: "demo-repo",
        allowedAgentIds,
        defaultDeveloperAgentId: TEST_IDS.bots.antigravity.agentId,
        defaultReviewerAgentId: TEST_IDS.bots.codex.agentId,
        requireSharePrefix: true
      }
    },
    muse: {
      enabled: museEnabled,
      requireVerifiedReply: overrides.requireVerifiedReply ?? true,
      enableMuseFlag: overrides.enableMuseFlag ?? museEnabled,
      enableNativeRunnerFlag: overrides.enableNativeRunnerFlag ?? museEnabled
    },
    reliability: {
      pollIntervalMs: 500,
      rescanWindowSize: 50,
      maxConcurrentTasks: 4,
      approvalTtlSeconds: overrides.approvalTtlSeconds ?? 900,
      maxDiscussRounds: overrides.maxDiscussRounds ?? 2,
      maxSubtaskDepth: overrides.maxSubtaskDepth ?? 3,
      stateDbPath: overrides.stateDbPath ?? ":memory:",
      rescanEveryNTicks: overrides.rescanEveryNTicks ?? 6,
      maxRetryAttempts: overrides.maxRetryAttempts ?? 5
    }
  };
}

export function createTestEnv(
  overrides: Record<string, string | undefined> = {}
): Record<string, string | undefined> {
  return {
    PAPERCLIP_BOARD_TOKEN: TEST_IDS.boardToken,
    DISCORD_BOT_TOKEN_PAPERCLIP: TEST_IDS.bots.paperclip.token,
    DISCORD_BOT_TOKEN_CODEX: TEST_IDS.bots.codex.token,
    DISCORD_BOT_TOKEN_ANTIGRAVITY: TEST_IDS.bots.antigravity.token,
    DISCORD_BOT_TOKEN_MUSE: TEST_IDS.bots.muse.token,
    ...overrides
  };
}

export function createTestBotTokens(
  overrides: Partial<Record<BotRole, string>> = {}
): Partial<Record<BotRole, string>> {
  return {
    paperclip: TEST_IDS.bots.paperclip.token,
    codex: TEST_IDS.bots.codex.token,
    antigravity: TEST_IDS.bots.antigravity.token,
    muse: TEST_IDS.bots.muse.token,
    ...overrides
  };
}

export interface VirtualClock {
  now: () => Date;
  nowIso: () => string;
  advanceMs: (ms: number) => void;
  setIso: (iso: string) => void;
}

export function createVirtualClock(initialIso = "2026-12-25T10:00:00.000Z"): VirtualClock {
  let currentMs = Date.parse(initialIso);
  return {
    now: () => new Date(currentMs),
    nowIso: () => new Date(currentMs).toISOString(),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
    setIso: (iso: string) => {
      currentMs = Date.parse(iso);
    }
  };
}
