import { afterEach, describe, expect, it } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import {
  evaluateMuseReadiness,
  MuseGate,
  validateAndSanitizeMuseBrief
} from "../src/muse-gate.js";
import { StateStore } from "../src/store.js";
import type { MuseBindingSnapshot } from "../src/types.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";

describe("A08: Meta Muse Optional Gate, Local 3-Bot Independence, Brief Boundary & Separate Revoke/Attest", () => {
  const storesToClose: StateStore[] = [];

  afterEach(() => {
    while (storesToClose.length > 0) {
      storesToClose.pop()?.close();
    }
  });

  function readyMuseBinding(): MuseBindingSnapshot {
    return {
      bindingId: "muse-bind-001",
      agentId: TEST_IDS.bots.muse.agentId,
      companyId: TEST_IDS.companyId,
      status: "ready",
      receiverContactAt: "2026-12-25T09:50:00.000Z",
      verifiedReplyAt: "2026-12-25T09:52:00.000Z",
      credentialState: "active",
      revision: 3,
      externalStopConfirmed: false
    };
  }

  it("runs 3-Bot local team (Paperclip, Codex, Antigravity) independently when Muse is disabled by default and skips disabled Muse without swapping agents", async () => {
    const clock = createVirtualClock("2026-12-25T14:00:00.000Z");
    const config = createTestConfig({ museEnabled: false });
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

    // 1. Targeting disabled Muse ALONE in parent channel -> blocked with clear notice, zero tasks created, zero swap!
    const museOnly = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.muse.userId}> research vector index tradeoffs`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.muse.userId, username: "Muse", bot: true }],
        timestamp: clock.nowIso()
      }
    });
    expect(museOnly.action).toBe("blocked");
    expect(museOnly.reason).toBe("no_available_agents");
    expect(fakePaperclip.issues.size).toBe(0);
    expect(fakePaperclip.wakeupCalls).toHaveLength(0);
    expect(
      discord
        .getChannelMessages(TEST_IDS.parentChannelId)
        .some((m) => m.content.includes("不会自动替换为其他 Agent"))
    ).toBe(true);

    // 2. Targeting @Codex @Muse -> creates local task for Codex ONLY, notifies Muse skipped (never swaps Antigravity in!)
    const codexAndMuse = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.codex.userId}> <@${TEST_IDS.bots.muse.userId}> compare WAL modes`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [
          { id: TEST_IDS.bots.codex.userId, username: "Codex", bot: true },
          { id: TEST_IDS.bots.muse.userId, username: "Muse", bot: true }
        ],
        timestamp: clock.nowIso()
      }
    });
    expect(codexAndMuse.action).toBe("task_created");
    expect(codexAndMuse.wokenAgentIds).toEqual([TEST_IDS.bots.codex.agentId]);
    expect(
      discord
        .getChannelMessages(codexAndMuse.threadId!)
        .some((m) => m.content.includes("Muse") && m.content.includes("不会自动替换"))
    ).toBe(true);

    // 3. Full local develop workflow (Antigravity dev + Codex review) runs cleanly with Muse disabled
    const devTask = await coordinator.handleInteraction({
      kind: "command",
      interactionId: "ix-a08-local-dev",
      interactionToken: "tok-ld",
      receivedByBot: "paperclip",
      guildId: TEST_IDS.guildId,
      channelId: TEST_IDS.parentChannelId,
      userId: TEST_IDS.ownerDiscordUserId,
      commandName: "task",
      options: { project: "demo", mode: "develop", request: "Local 3-bot develop flow" }
    });
    expect(devTask.ok).toBe(true);
    fakePaperclip.submitDeveloperForReview(
      devTask.issueId!,
      TEST_IDS.bots.antigravity.agentId,
      "[share] Local implementation ready base_sha=1111111 head_sha=2222222"
    );
    fakePaperclip.submitReviewerDecision(
      devTask.issueId!,
      TEST_IDS.bots.codex.agentId,
      "approve",
      "[share] Local review approved"
    );
    await coordinator.syncThread(devTask.threadId!);
    await coordinator.drainOutbox();

    const devMsgs = discord.getChannelMessages(devTask.threadId!);
    expect(devMsgs.some((m) => m.author.id === TEST_IDS.bots.antigravity.userId)).toBe(true);
    expect(devMsgs.some((m) => m.author.id === TEST_IDS.bots.codex.userId)).toBe(true);
  });

  it("rejects Muse readiness whenever any precondition fails (including receiver-contact-only without verifiedReplyAt)", () => {
    const readyCfg = createTestConfig({ museEnabled: true });
    const readyBinding = readyMuseBinding();

    // Baseline all green
    expect(evaluateMuseReadiness(readyCfg, readyBinding).ready).toBe(true);

    // 1. Disabled in config
    expect(
      evaluateMuseReadiness(createTestConfig({ museEnabled: false }), readyBinding).blockingReasons
    ).toContain("muse_disabled_in_config");

    // 2. Not in authenticated mode
    expect(
      evaluateMuseReadiness(
        createTestConfig({ museEnabled: true, deploymentMode: "local_trusted" }),
        readyBinding
      ).blockingReasons
    ).toContain("paperclip_not_in_authenticated_mode");

    // 3. Invalid / non-bare HTTPS publicBaseUrl (HTTP, loopback, or path)
    for (const badUrl of [null, "http://paperclip.example.com", "https://127.0.0.1:3100", "https://paperclip.example.com/subpath"]) {
      expect(
        evaluateMuseReadiness(
          createTestConfig({ museEnabled: true, publicBaseUrl: badUrl }),
          readyBinding
        ).blockingReasons
      ).toContain("paperclip_public_https_origin_missing_or_invalid");
    }

    // 4. Missing enableMuse or enableNativeRunner flags
    expect(
      evaluateMuseReadiness(
        createTestConfig({ museEnabled: true, enableMuseFlag: false }),
        readyBinding
      ).blockingReasons
    ).toContain("paperclip_flag_enableMuse_not_confirmed");

    expect(
      evaluateMuseReadiness(
        createTestConfig({ museEnabled: true, enableNativeRunnerFlag: false }),
        readyBinding
      ).blockingReasons
    ).toContain("paperclip_flag_enableNativeRunner_not_confirmed");

    // 5. requireVerifiedReply false
    expect(
      evaluateMuseReadiness(
        createTestConfig({ museEnabled: true, requireVerifiedReply: false }),
        readyBinding
      ).blockingReasons
    ).toContain("require_verified_reply_must_be_true");

    // 6. CRITICAL A08 CHECK: receiver-contact-only (receiverContactAt set, verifiedReplyAt NULL) MUST FAIL!
    const receiverOnly: MuseBindingSnapshot = {
      ...readyBinding,
      status: "ready",
      receiverContactAt: "2026-12-25T09:50:00.000Z",
      verifiedReplyAt: null
    };
    const recOnlyRes = evaluateMuseReadiness(readyCfg, receiverOnly);
    expect(recOnlyRes.ready).toBe(false);
    expect(recOnlyRes.blockingReasons).toContain("muse_verified_background_reply_missing");

    // 7. Pending / revoked / inactive credential
    expect(evaluateMuseReadiness(readyCfg, null).ready).toBe(false);
    expect(
      evaluateMuseReadiness(readyCfg, { ...readyBinding, status: "pending" }).blockingReasons
    ).toContain("muse_binding_status_not_ready:pending");
    expect(
      evaluateMuseReadiness(readyCfg, { ...readyBinding, credentialState: "revoked" }).blockingReasons
    ).toContain("muse_credential_not_active:revoked");
  });

  it("blocks raw code, local paths, .env, and secrets from Muse research briefs; dispatches clean sanitized brief to verified Muse & posts under real Muse Bot User ID", async () => {
    // Unit checks for validateAndSanitizeMuseBrief
    expect(validateAndSanitizeMuseBrief("```ts\nconst x = 1;\n```").allowed).toBe(false);
    expect(validateAndSanitizeMuseBrief("import foo from './bar';").allowed).toBe(false);
    expect(validateAndSanitizeMuseBrief("Check /Users/alice/private-repo/src/auth.ts").allowed).toBe(false);
    expect(validateAndSanitizeMuseBrief("Read .env.production for settings").allowed).toBe(false);
    expect(
      validateAndSanitizeMuseBrief("Use sk-proj-secret1234567890abcdef for benchmark").allowed
    ).toBe(false);
    expect(
      validateAndSanitizeMuseBrief("Compare published consensus latency tradeoffs for Raft vs Paxos").allowed
    ).toBe(true);

    // End-to-end verified Muse dispatch + reply sync + blocked unsafe brief
    const clock = createVirtualClock("2026-12-25T14:30:00.000Z");
    const config = createTestConfig({ museEnabled: true });
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const museGate = new MuseGate(config, fakePaperclip, store);
    const coordinator = new TeamCoordinator({
      config,
      paperclip: fakePaperclip,
      discord,
      store,
      museGate,
      env: createTestEnv(),
      now: clock.now
    });

    // First set Muse to receiver_only (no verifiedReplyAt) -> root @Muse MUST be blocked without creating Muse-assigned task!
    fakePaperclip.setMuseBinding(TEST_IDS.companyId, TEST_IDS.bots.muse.agentId, {
      ...readyMuseBinding(),
      verifiedReplyAt: null
    });

    const blockedUnready = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.muse.userId}> Summarize OAuth PKCE RFCs`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.muse.userId, username: "Muse", bot: true }],
        timestamp: clock.nowIso()
      }
    });
    expect(blockedUnready.action).toBe("blocked");
    expect(fakePaperclip.wakeupCalls).toHaveLength(0);

    // Now set Muse to fully ready with verifiedReplyAt
    fakePaperclip.setMuseBinding(TEST_IDS.companyId, TEST_IDS.bots.muse.agentId, readyMuseBinding());

    // Unsafe brief with code fence / secret MUST be blocked BEFORE dispatching to Muse!
    const blockedUnsafe = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.muse.userId}> Inspect /Users/secret/app.ts and \`\`\`ts\nexport function hack() {}\n\`\`\``,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.muse.userId, username: "Muse", bot: true }],
        timestamp: clock.nowIso()
      }
    });
    expect(blockedUnsafe.action).toBe("blocked");
    expect(fakePaperclip.wakeupCalls).toHaveLength(0);

    // Valid sanitized research brief dispatches cleanly to Muse!
    const okDispatch = await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: TEST_IDS.parentChannelId,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.muse.userId}> Compare RFC 7636 PKCE and OAuth 2.1 security recommendations`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.muse.userId, username: "Muse", bot: true }],
        timestamp: clock.nowIso()
      }
    });
    expect(okDispatch.action).toBe("task_created");
    expect(okDispatch.wokenAgentIds).toEqual([TEST_IDS.bots.muse.agentId]);

    // Real task reply from Muse syncs to Discord strictly under Muse Bot User ID!
    fakePaperclip.addServerComment(okDispatch.issueId!, {
      body: "[share] Muse research summary: OAuth 2.1 mandates S256 PKCE for all public clients.",
      authorAgentId: TEST_IDS.bots.muse.agentId
    });
    await coordinator.syncThread(okDispatch.threadId!);
    await coordinator.drainOutbox();

    const museMsg = discord
      .getChannelMessages(okDispatch.threadId!)
      .find((m) => m.content.includes("OAuth 2.1 mandates S256 PKCE"));
    expect(museMsg).toBeDefined();
    expect(museMsg!.author.id).toBe(TEST_IDS.bots.muse.userId);

    // In-thread @Muse with raw code brief -> blocked AND warning posted to thread!
    const wakeCountBefore = fakePaperclip.wakeupCalls.length;
    await coordinator.handleInboundMessage({
      receivedByBot: "paperclip",
      receiverHasMessageContentIntent: true,
      message: {
        id: discord.nextSnowflake(),
        channelId: okDispatch.threadId!,
        guildId: TEST_IDS.guildId,
        content: `<@${TEST_IDS.bots.muse.userId}> also look at /etc/passwd`,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: [{ id: TEST_IDS.bots.muse.userId, username: "Muse", bot: true }],
        timestamp: clock.nowIso()
      }
    });
    expect(fakePaperclip.wakeupCalls.length).toBe(wakeCountBefore);
    expect(
      discord
        .getChannelMessages(okDispatch.threadId!)
        .some(
          (m) =>
            m.author.id === TEST_IDS.bots.paperclip.userId &&
            m.content.includes("Muse 未通过 A08 就绪/脱敏校验")
        )
    ).toBe(true);
  });

  it("records revoke (externalStopConfirmed: false) separately from attest-stop and attest-detector-cleanup", async () => {
    const config = createTestConfig({ museEnabled: true });
    const fakePaperclip = new FakePaperclipServer();
    const store = new StateStore(":memory:");
    storesToClose.push(store);
    const museGate = new MuseGate(config, fakePaperclip, store);

    fakePaperclip.setMuseBinding(TEST_IDS.companyId, TEST_IDS.bots.muse.agentId, readyMuseBinding());

    // Step 1: Revoke OAuth binding -> externalStopConfirmed MUST be false!
    const revokeRes = await museGate.revokeBinding({
      companyId: TEST_IDS.companyId,
      agentId: TEST_IDS.bots.muse.agentId,
      actorId: TEST_IDS.ownerDiscordUserId,
      reason: "End of research experiment"
    });
    expect(revokeRes.revoked).toBe(true);
    expect(revokeRes.externalStopConfirmed).toBe(false);
    expect(revokeRes.revision).toBe(4);

    // After revocation, Muse readiness MUST fail immediately
    const readinessAfterRevoke = await museGate.checkReadiness(TEST_IDS.companyId);
    expect(readinessAfterRevoke.ready).toBe(false);

    // Step 2: Separate operator stop attestation
    const stopSnap = await museGate.attestStop({
      companyId: TEST_IDS.companyId,
      agentId: TEST_IDS.bots.muse.agentId,
      stopBoundary: "muse_process_stopped_and_oauth_removed",
      expectedRevision: revokeRes.revision!,
      actorId: TEST_IDS.ownerDiscordUserId
    });
    expect(stopSnap.externalStopConfirmed).toBe(true);
    expect(stopSnap.stopBoundary).toBe("muse_process_stopped_and_oauth_removed");
    expect(stopSnap.revision).toBe(5);

    // Step 3: Detector cleanup attestation rejects invalid SHA-256, accepts valid 64-hex SHA-256
    await expect(
      museGate.attestDetectorCleanup({
        companyId: TEST_IDS.companyId,
        agentId: TEST_IDS.bots.muse.agentId,
        observationSha256: "not-a-sha256",
        expectedRevision: stopSnap.revision!,
        actorId: TEST_IDS.ownerDiscordUserId
      })
    ).rejects.toThrow(/64-character hex SHA-256/);

    const validDigest = "a".repeat(64);
    const cleanupSnap = await museGate.attestDetectorCleanup({
      companyId: TEST_IDS.companyId,
      agentId: TEST_IDS.bots.muse.agentId,
      observationSha256: validDigest,
      expectedRevision: stopSnap.revision!,
      actorId: TEST_IDS.ownerDiscordUserId
    });
    expect(cleanupSnap.detectorCleanupObservationSha256).toBe(validDigest);
    expect(cleanupSnap.revision).toBe(6);

    // Verify all 3 distinct lifecycle events recorded separately in audit_log!
    const actions = store.listAuditLogs().map((a) => ({ action: a.action, outcome: a.outcome }));
    expect(actions).toEqual([
      { action: "muse_binding_revoked", outcome: "revoked_external_stop_unconfirmed" },
      { action: "muse_stop_attested", outcome: "attested" },
      { action: "muse_detector_cleanup_attested", outcome: "attested" }
    ]);
  });
});
