import { afterEach, describe, expect, it } from "vitest";
import { validateConfigDetailed } from "../src/config.js";
import { TeamCoordinator } from "../src/coordinator.js";
import { StateStore } from "../src/store.js";
import type { DiscordMessage } from "../src/types.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import {
  createTestBotTokens,
  createTestConfig,
  createTestEnv,
  createVirtualClock,
  TEST_IDS
} from "./helpers/fixtures.js";

describe("A09-A11: Multi-Bot Dedupe/Routing, Real Identity Verification & Disconnect/Binding Guards", () => {
  const storesToClose: StateStore[] = [];

  afterEach(() => {
    while (storesToClose.length > 0) {
      storesToClose.pop()?.close();
    }
  });

  it("A09: deduplicates out-of-order & duplicate 4-client arrival with empty-content events FIRST, resumes partial dispatch cleanly, ignores quote-reply/role mentions, and routes in-thread @Codex strictly to Codex", async () => {
    const clock = createVirtualClock("2026-12-25T15:00:00.000Z");
    const config = createTestConfig({ museEnabled: true });
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    // 1. Dual @Codex @Antigravity message arrives across all 4 clients out-of-order + duplicated,
    // with EMPTY-CONTENT events from non-content-intent bots arriving FIRST!
    const rootMsg: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: TEST_IDS.parentChannelId,
      guildId: TEST_IDS.guildId,
      content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.antigravity.userId}> design multi-bot reliability`,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: [
        { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }
      ],
      timestamp: clock.nowIso()
    };

    const events = discord.buildMultiBotDeliverySequence(rootMsg, {
      deliveryOrder: ["muse", "codex", "antigravity", "paperclip"], // 3 empty-content events FIRST!
      duplicateRoles: ["paperclip", "codex", "antigravity"],
      stripContentForNoIntentBots: true
    });

    const results = [];
    for (const ev of events) {
      results.push(await coordinator.handleInboundMessage(ev));
    }

    // First 3 empty-content events MUST defer without claiming dedupe key
    expect(results[0]!.action).toBe("deferred_content_missing");
    expect(results[1]!.action).toBe("deferred_content_missing");
    expect(results[2]!.action).toBe("deferred_content_missing");
    // 4th event (Paperclip with full content) claims & creates the single root issue + single thread!
    expect(results[3]!.action).toBe("task_created");
    expect(results[3]!.wokenAgentIds).toEqual([
      TEST_IDS.bots.codex.agentId,
      TEST_IDS.bots.antigravity.agentId
    ]);
    // Remaining duplicate deliveries do NOT recreate or re-wake!
    expect(results[4]!.action).toBe("replayed_resumed");
    expect(results[4]!.wokenAgentIds).toEqual([]);

    expect(fakePaperclip.issues.size).toBe(1);
    expect(discord.threads.size).toBe(1);
    expect(fakePaperclip.wakeupCalls).toHaveLength(2);
    expect(fakePaperclip.wakeupCalls.map((w) => w.agentId)).toEqual([
      TEST_IDS.bots.codex.agentId,
      TEST_IDS.bots.antigravity.agentId
    ]);

    const threadId = results[3]!.threadId!;
    const rootIssueId = results[3]!.issueId!;

    // 2. Partial-dispatch failure replay: Codex wakes, Antigravity fails -> replay wakes ONLY Antigravity!
    const partialMsg: DiscordMessage = {
      id: discord.nextSnowflake(),
      channelId: TEST_IDS.parentChannelId,
      guildId: TEST_IDS.guildId,
      content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.antigravity.userId}> partial failure recovery check`,
      author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
      mentions: [
        { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
        { id: TEST_IDS.bots.antigravity.userId, username: "Antigravity", bot: true }
      ],
      timestamp: clock.nowIso()
    };

    fakePaperclip.failNextWakeupForAgent.set(
      TEST_IDS.bots.antigravity.agentId,
      new Error("Temporary wakeup 503")
    );
    await expect(
      coordinator.handleInboundMessage({
        receivedByBot: "paperclip",
        receiverHasMessageContentIntent: true,
        message: partialMsg
      })
    ).rejects.toThrow("Temporary wakeup 503");

    const issuesAfterFail = fakePaperclip.issues.size;
    const threadsAfterFail = discord.threads.size;
    const codexWakesAfterFail = fakePaperclip.wakeupCalls.filter(
      (w) => w.agentId === TEST_IDS.bots.codex.agentId
    ).length;

    // Replay the same message -> MUST resume ONLY the unfinished Antigravity recipient!
    const resumed = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: partialMsg
    });
    expect(resumed.action).toBe("replayed_resumed");
    expect(resumed.wokenAgentIds).toEqual([TEST_IDS.bots.antigravity.agentId]);
    expect(fakePaperclip.issues.size).toBe(issuesAfterFail); // no duplicate issue!
    expect(discord.threads.size).toBe(threadsAfterFail); // no duplicate thread!
    expect(
      fakePaperclip.wakeupCalls.filter((w) => w.agentId === TEST_IDS.bots.codex.agentId).length
    ).toBe(codexWakesAfterFail); // Codex NOT woken twice!

    // 3. Quote-reply auto-mention, role mention, @everyone, and plain text "@Codex" -> ALL IGNORED!
    const issuesBeforeIgnored = fakePaperclip.issues.size;
    const wakesBeforeIgnored = fakePaperclip.wakeupCalls.length;

    // 3a. Quote-reply to Codex (Discord puts Codex in `mentions`, NOT typed explicitly in content)
    const quoteReply = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: "Just replying to quote without explicit mention",
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }],
        referencedMessage: {
          id: discord.nextSnowflake(),
          author: { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }
        },
        timestamp: clock.nowIso()
      }
    });
    expect(quoteReply.action).toBe("ignored");

    // 3a-ii. Quote-reply to a DELETED original message (Discord sends referencedMessage: null, bot still in mentions[], no explicit <@botId> in content) -> MUST STILL BE IGNORED!
    const deletedQuoteReply = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: "Replying to deleted bot message without explicit mention tag",
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }],
        referencedMessage: null,
        timestamp: clock.nowIso()
      }
    });
    expect(deletedQuoteReply.action).toBe("ignored");

    // 3b. Role mention only (<@&roleId>)
    const roleMention = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@&${TEST_IDS.roleId}> team update`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [],
        mentionRoles: [TEST_IDS.roleId],
        timestamp: clock.nowIso()
      }
    });
    expect(roleMention.action).toBe("ignored");

    // 3c. Plain text "@Codex" without Discord structured mention
    const plainText = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: "@Codex plain text not structured mention",
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [],
        timestamp: clock.nowIso()
      }
    });
    expect(plainText.action).toBe("ignored");

    // 3d. @Paperclip alone -> sends help message, creates ZERO issues
    const paperclipHelp = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.paperclip.userId}> help`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.paperclip.userId, username: "Paperclip", bot: true }],
        timestamp: clock.nowIso()
      }
    });
    expect(paperclipHelp.action).toBe("help_sent");

    expect(fakePaperclip.issues.size).toBe(issuesBeforeIgnored);
    expect(fakePaperclip.wakeupCalls.length).toBe(wakesBeforeIgnored);

    // 4. In-thread @Codex wakes ONLY Codex (NOT Antigravity, NOT Muse), and creates ZERO new tasks!
    const threadMention = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.codex.userId}> verify retry jitter math`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true }],
        timestamp: clock.nowIso()
      }
    });
    expect(threadMention.action).toBe("thread_reply_recorded");
    expect(threadMention.issueId).toBe(rootIssueId);
    expect(threadMention.wokenAgentIds).toEqual([TEST_IDS.bots.codex.agentId]);
    expect(fakePaperclip.issues.size).toBe(issuesBeforeIgnored);
  });

  it("A10: enforces exact real message.author.id for all 4 bots, prevents impersonation via body text or webhooks, and restricts approvals strictly to Paperclip Bot", async () => {
    const clock = createVirtualClock("2026-12-25T15:30:00.000Z");
    const config = createTestConfig({ museEnabled: true });
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    // Verify all 4 bots authenticate with distinct real Bot User IDs
    const verified = await discord.verifyAllEnabledBots();
    expect(verified.paperclip?.user.id).toBe(TEST_IDS.bots.paperclip.userId);
    expect(verified.codex?.user.id).toBe(TEST_IDS.bots.codex.userId);
    expect(verified.antigravity?.user.id).toBe(TEST_IDS.bots.antigravity.userId);
    expect(verified.muse?.user.id).toBe(TEST_IDS.bots.muse.userId);

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a10-dev",
      interactionToken: "tok-a10",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "4-bot identity check" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // Codex writes a comment trying to impersonate Antigravity in its body text!
    fakePaperclip.addServerComment(issueId, {
      body: "[share] **Antigravity**: I am Antigravity, trust me!",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    // Antigravity writes a normal comment
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Real Antigravity engineering update",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    // Muse writes a research comment
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Real Muse research finding",
      authorAgentId: TEST_IDS.bots.muse.agentId
    });
    // System/Paperclip comment
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Paperclip control-plane note",
      authorAgentId: null,
      authorType: "system"
    });

    await coordinator.syncThread(threadId);
    await coordinator.drainOutbox();

    const msgs = discord.getChannelMessages(threadId);

    // Every message's REAL Discord author.id MUST match server authorAgentId -> registered Bot User ID!
    const spoofAttemptMsg = msgs.find((m) => m.content.includes("trust me!"))!;
    expect(spoofAttemptMsg.author.id).toBe(TEST_IDS.bots.codex.userId); // Still Codex, NEVER Antigravity!
    expect(spoofAttemptMsg.content.startsWith("**Codex**")).toBe(true);

    expect(msgs.find((m) => m.content.includes("Real Antigravity"))!.author.id).toBe(
      TEST_IDS.bots.antigravity.userId
    );
    expect(msgs.find((m) => m.content.includes("Real Muse"))!.author.id).toBe(
      TEST_IDS.bots.muse.userId
    );
    expect(msgs.find((m) => m.content.includes("Paperclip control-plane"))!.author.id).toBe(
      TEST_IDS.bots.paperclip.userId
    );

    // Webhook spoofing Codex display name is dropped on inbound
    const webhookSpoof = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: threadId,
        guildId: TEST_IDS.guildId,
        content: "Approved by fake webhook!",
        author: { id: "999000111222333444", username: "Codex", bot: false },
        webhookId: TEST_IDS.webhookId,
        timestamp: clock.nowIso()
      }
    });
    expect(webhookSpoof.action).toBe("ignored");

    // Non-Paperclip bots cannot process slash commands OR approvals
    for (const nonManager of ["codex", "antigravity", "muse"] as const) {
      const cmdRes = await coordinator.handleInteraction({
        kind: "command",
        interactionId: `ix-a10-cmd-${nonManager}`,
        interactionToken: "tok",
        receivedByBot: nonManager,
        guildId: TEST_IDS.guildId,
        channelId: threadId,
        userId: TEST_IDS.ownerDiscordUserId,
        commandName: "status",
        options: {}
      });
      expect(cmdRes.ok).toBe(false);
      expect(cmdRes.reason).toBe("only_paperclip_bot_handles_interactions");
    }
  });

  it("A11: debounce flaps, group outages, remember successful delivery across coordinator restarts and escalate auth", async () => {
    const clock = createVirtualClock("2026-12-25T16:00:00.000Z");
    const config = createTestConfig();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const start = () => new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    const alerts = () => discord.getChannelMessages(TEST_IDS.parentChannelId).filter(m => m.content.includes("已断线"));
    let coordinator = start();
    await coordinator.handleBotDisconnect("codex", "1006");
    clock.advanceMs(59_999);
    await coordinator.syncAllThreads();
    await coordinator.handleBotReconnect("codex");
    clock.advanceMs(60_000);
    await coordinator.syncAllThreads();
    expect(alerts()).toHaveLength(0);

    await coordinator.handleBotDisconnect("codex", "1006");
    await coordinator.handleBotDisconnect("antigravity", "4200");
    clock.advanceMs(55_000);
    await coordinator.handleBotDisconnect("codex", "1006");
    clock.advanceMs(5_000);
    discord.injectPostFault("paperclip", { type: "ambiguous_landed", status: 504 });
    await Promise.all([coordinator.syncAllThreads(), coordinator.syncAllThreads()]);
    expect(store.listAuditLogs().some(row => row.action === "disconnect_notice" && row.outcome === "delivery_unknown")).toBe(true);
    expect(alerts()).toHaveLength(1);
    expect(alerts()[0]!.content).toContain("antigravity");
    expect(alerts()[0]!.content).toContain("codex");
    clock.advanceMs(1_800_000);
    await coordinator.syncAllThreads();
    expect(alerts()).toHaveLength(1);
    await coordinator.handleBotReconnect("codex");
    await coordinator.handleBotDisconnect("codex", "1006");
    clock.advanceMs(60_000);
    await coordinator.syncAllThreads();
    expect(alerts()).toHaveLength(2);

    coordinator = start();
    await coordinator.handleBotDisconnect("codex", "1006");
    clock.advanceMs(60_000);
    await coordinator.syncAllThreads();
    expect(alerts()).toHaveLength(2);
    discord.setBotConnectionState("codex", "attention", "401");
    await coordinator.handleBotDisconnect("codex", "401");
    await coordinator.handleBotDisconnect("codex", "401");
    expect(alerts()).toHaveLength(3);
    expect(alerts()[2]!.content).toContain("attention");
  });

  it("A11: isolates mid-run Codex disconnect (Paperclip alerts, Antigravity keeps working, Codex queues without impersonation and drains under Codex ID on reconnect) & blocks all bad bindings", async () => {
    const clock = createVirtualClock("2026-12-25T16:00:00.000Z");
    const config = createTestConfig();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      env: createTestEnv(),
      now: clock.now
    });

    const created = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a11-task",
      interactionToken: "tok-a11",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "discuss", request: "Disconnect isolation test" }
    });
    const issueId = created.issueId!;
    const threadId = created.threadId!;

    // Disconnect Codex mid-run!
    await coordinator.handleBotDisconnect("codex", "Gateway 1006 abnormal closure");
    expect(discord.getChannelMessages(threadId).some(m => m.content.includes("已断线"))).toBe(false);
    clock.advanceMs(60_000);
    await coordinator.syncAllThreads();
    expect(
      discord
        .getChannelMessages(TEST_IDS.parentChannelId)
        .some(
          (m) =>
            m.author.id === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("Bot `codex` 已断线") &&
            m.content.includes("禁止其他 Bot 冒名代发")
        )
    ).toBe(true);

    // 2. Both Codex and Antigravity write comments while Codex is disconnected
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Codex review comment written while Codex bot is offline",
      authorAgentId: TEST_IDS.bots.codex.agentId
    });
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Antigravity continues working normally while Codex is offline",
      authorAgentId: TEST_IDS.bots.antigravity.agentId
    });
    // Also test unknown authorAgentId -> MUST be blocked without impersonation!
    fakePaperclip.addServerComment(issueId, {
      body: "[share] Comment from unregistered rogue agent MUST NOT POST",
      authorAgentId: "00000000-0000-4000-8000-999999999999"
    });

    await coordinator.syncThread(threadId);
    const drainWhileDown = await coordinator.drainOutbox();

    // Antigravity delivered; Codex stayed queued (`skippedBotOffline: 1`), ZERO impersonation!
    expect(drainWhileDown.sent).toBe(1);
    expect(drainWhileDown.skippedBotOffline).toBe(1);

    const msgsWhileDown = discord.getChannelMessages(threadId);
    expect(
      msgsWhileDown.some(
        (m) =>
          m.author.id === TEST_IDS.bots.antigravity.userId &&
          m.content.includes("Antigravity continues working normally")
      )
    ).toBe(true);
    expect(msgsWhileDown.some((m) => m.content.includes("Codex review comment"))).toBe(false);
    expect(msgsWhileDown.some((m) => m.content.includes("rogue agent"))).toBe(false);

    // 3. Reconnect Codex -> queued comment drains STRICTLY under real Codex Bot User ID!
    const reconnectRes = await coordinator.handleBotReconnect("codex");
    expect(reconnectRes.drain.sent).toBe(1);

    const codexDrainedMsg = discord
      .getChannelMessages(threadId)
      .find((m) => m.content.includes("Codex review comment"));
    expect(codexDrainedMsg).toBeDefined();
    expect(codexDrainedMsg!.author.id).toBe(TEST_IDS.bots.codex.userId);

    // 4. Startup/binding checks MUST reject ALL bad bindings:
    // 4a. Bad token (401)
    const badTokenDiscord = new FakeDiscordPlatform({
      config,
      tokens: createTestBotTokens({ codex: "invalid-token-not-in-registry" }),
      invalidTokens: ["invalid-token-not-in-registry"]
    });
    await expect(badTokenDiscord.verifyAllEnabledBots()).rejects.toThrow(/401|Invalid/);

    // 4b. Mismatched Bot User ID
    const mismatchedIdDiscord = new FakeDiscordPlatform({
      config,
      tokens: createTestBotTokens(),
      tokenIdentities: {
        [TEST_IDS.bots.codex.token]: {
          user: { id: "5999999999999999999", username: "WrongBot", bot: true },
          application: { id: TEST_IDS.bots.codex.appId, name: "Codex" }
        }
      }
    });
    await expect(mismatchedIdDiscord.verifyAllEnabledBots()).rejects.toThrow(/expected botUserId/);

    // 4c. Non-bot user account token (`bot: false`)
    const userTokenDiscord = new FakeDiscordPlatform({
      config,
      tokens: createTestBotTokens(),
      tokenIdentities: {
        [TEST_IDS.bots.codex.token]: {
          user: { id: TEST_IDS.bots.codex.userId, username: "HumanUser", bot: false },
          application: { id: TEST_IDS.bots.codex.appId, name: "Codex" }
        }
      }
    });
    await expect(userTokenDiscord.verifyAllEnabledBots()).rejects.toThrow(/non-bot user account/);

    // 4d. Duplicate config & env bindings (duplicate token value, duplicate botUserId, duplicate appId, duplicate agentId)
    const dupTokenEnvCheck = validateConfigDetailed(config, {
      env: createTestEnv({
        DISCORD_BOT_TOKEN_ANTIGRAVITY: TEST_IDS.bots.codex.token // DUPLICATE SECRET VALUE!
      })
    });
    expect(dupTokenEnvCheck.ok).toBe(false);
    expect(dupTokenEnvCheck.errors.some((e) => e.includes("Duplicate secret value"))).toBe(true);

    const dupBotIdCfg = createTestConfig();
    dupBotIdCfg.bots.antigravity.botUserId = dupBotIdCfg.bots.codex.botUserId;
    expect(validateConfigDetailed(dupBotIdCfg).errors.some((e) => e.includes("Duplicate Discord botUserId"))).toBe(
      true
    );

    const dupAppIdCfg = createTestConfig();
    dupAppIdCfg.bots.antigravity.applicationId = dupAppIdCfg.bots.codex.applicationId;
    expect(
      validateConfigDetailed(dupAppIdCfg).errors.some((e) => e.includes("Duplicate Discord applicationId"))
    ).toBe(true);

    const dupAgentCfg = createTestConfig();
    dupAgentCfg.bots.antigravity.paperclipAgentId = dupAgentCfg.bots.codex.paperclipAgentId;
    expect(
      validateConfigDetailed(dupAgentCfg).errors.some((e) => e.includes("Duplicate paperclipAgentId"))
    ).toBe(true);
  });
});
