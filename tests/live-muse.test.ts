import { describe, expect, it } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { MuseGate, evaluateMuseReadiness } from "../src/muse-gate.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, TEST_IDS } from "./helpers/fixtures.js";

// Wire fixtures follow v2026.1221.0 museBoardRoutes and broker.bindingForAgent.
// No network or credentials. These tests cannot qualify the live Muse account.
const companyId = TEST_IDS.companyId;
const agentId = TEST_IDS.bots.muse.agentId;
const actorId = TEST_IDS.ownerDiscordUserId;
const bindingId = "1693d095-9002-49a0-ae89-1f2e84d1d784";
const timestamp = "2026-12-25T10:00:00.000Z";
const boundary = {
  bindingId, generation: 2,
  assignmentId: "320dc922-5065-41aa-af85-ae7ccf72880e",
  runId: "928b07e5-837f-49b5-b68a-aa1e11260bb2",
  turnId: "test", assignmentRevision: 1,
  stopNonce: "0dfab9bd-974e-4091-aa64-b031237745df", operationBoundary: null
};
const connection = {
  enabled: true, publicOrigin: "https://paperclip.example.com", agentStatus: "idle",
  agentLifecycleState: "active", canConfigureConnection: true, usage: null, cost: null,
  binding: {
    id: bindingId, generation: 2, revision: 7, status: "ready", paired: true,
    receiverDetected: true, backgroundReplyVerified: true,
    lastReceiverContactAt: timestamp, lastVerifiedReplyAt: timestamp, credentialState: "active",
    stop: { status: "cannot_confirm", boundary, bindingRevision: 7, nativeEffectsUnknown: false }
  }
};

function clientFor(payload: unknown, posts: unknown[] = []) {
  return new PaperclipHttpClient({
    baseUrl: "http://127.0.0.1:3100", boardToken: TEST_IDS.boardToken,
    fetchImpl: async (url, init) => {
      if (init?.method === "GET") return Response.json(payload);
      posts.push(JSON.parse(String(init?.body)));
      if (String(url).endsWith("/revoke")) return new Response(null, {status: 204});
      if (String(url).endsWith("/attest-stop")) {
        return Response.json({status: "operator_attested", nativeEffectsUnknown: false, externalStopConfirmed: false});
      }
      return Response.json({revision: 10, evidence: {bindingId, recordedAt: timestamp}});
    }
  });
}

describe("Muse pinned board contract and explicit permission", () => {
  it("maps server timestamps, refuses disabled, mismatched origin and missing background proof", async () => {
    const config = createTestConfig({ museEnabled: true });
    const check = async (payload: unknown) =>
      evaluateMuseReadiness(config, await clientFor(payload).getMuseBinding(companyId, agentId)).ready;
    expect(await check(connection)).toBe(true);
    expect(await check({...connection, enabled: false})).toBe(false);
    expect(await check({...connection, publicOrigin: "https://another.example.org"})).toBe(false);
    expect(await check({...connection, binding: {...connection.binding, backgroundReplyVerified: false}})).toBe(false);
    expect(await check({...connection, binding: {...connection.binding, lastVerifiedReplyAt: null, verifiedReplyAt: timestamp}})).toBe(false);
  });

  it("uses strict identity, explicit stop and detector evidence, without pretending the worker stopped", async () => {
    const posts: unknown[] = [];
    const client = clientFor(connection, posts);
    const store = new StateStore(":memory:");
    try {
      const gate = new MuseGate(createTestConfig({museEnabled:true}), client, store);
      const snapshot = await client.getMuseBinding(companyId, agentId);
      expect((await gate.revokeBinding({companyId, agentId, actorId})).externalStopConfirmed).toBe(false);
      expect(posts[0]).toEqual({bindingId, generation: 2, expectedRevision: 7});
      const stop = {companyId, agentId, actorId, stopBoundary: snapshot!.stopBoundary!, expectedRevision: 8};
      await expect(gate.attestStop(stop)).rejects.toThrow("workerStopped");
      expect((await gate.attestStop({...stop, workerStopped:true})).externalStopConfirmed).toBe(false);
      expect(posts[1]).toEqual({boundary, expectedRevision: 8, workerStopped: true});
      const observationSha256 = "a".repeat(64);
      const evidence = {
        bindingId, generation: 2, qualificationId: null, hookScript: "detector.sh", detectorRemoved: true,
        observation: {method: "hooks.list", includeDisabled: true, hookId: "hook1", outcome: "exact_hook_absent", observedAt: timestamp, sha256: observationSha256}
      } as const;
      const cleaned = await gate.attestDetectorCleanup({companyId, agentId, actorId, expectedRevision: 9, observationSha256, evidence});
      expect(cleaned.detectorCleanupAttestedAt).toEqual(timestamp);
      expect(posts[2]).toEqual({...evidence, expectedRevision:9});
    } finally { store.close(); }
  });

  it("only routes explicit single-agent research to the allowlisted project and never forwards thread follow-ups", async () => {
    const config = createTestConfig({museEnabled:true, includeMuseInProject:false});
    const local = config.projects.demo!;
    config.projects.research = {...local, projectId: "research", allowedAgentIds: [...local.allowedAgentIds, agentId]};
    const paperclip = new FakePaperclipServer();
    const discord = new FakeDiscordPlatform({config});
    const store = new StateStore(":memory:");
    try {
      const coordinator = new TeamCoordinator({config, paperclip, discord, store, env: createTestEnv()});
      paperclip.setMuseBinding(companyId, agentId, (await clientFor(connection).getMuseBinding(companyId, agentId))!);
      const dispatch = (channelId: string) => coordinator.handleInboundMessage({
        receivedByBot: "paperclip", receiverHasMessageContentIntent: true,
        message: {
          channelId, guildId: TEST_IDS.guildId, id: discord.nextSnowflake(),
          author: {id:actorId, username:"Owner", bot:false}, timestamp,
          content: "<@" + TEST_IDS.bots.muse.userId + "> Summarize public standards",
          mentions: [{id:TEST_IDS.bots.muse.userId, username:"Muse", bot:true}]
        }
      });
      const result = await dispatch(TEST_IDS.parentChannelId);
      const issue = await paperclip.getIssue(result.issueId!);
      expect(issue.projectId).toBe("research");
      expect(issue.description).not.toContain(actorId);
      expect((await dispatch(result.threadId!)).action).toBe("blocked");
      expect(paperclip.commentsByIssue.get(issue.id)).toHaveLength(0);
      const command = {
        kind: "command", interactionId: "note-r1", interactionToken: "test", receivedByBot: "paperclip",
        guildId:TEST_IDS.guildId, channelId: result.threadId!, userId: actorId, commandName:"note", options:{content:"new private notes"}
      } as const;
      expect((await coordinator.handleInteraction(command)).ok).toBe(false);
      expect(paperclip.commentsByIssue.get(issue.id)).toHaveLength(0);
      paperclip.wakeupCalls.length = 0;
      await coordinator.handleInteraction({...command, interactionId:"task-r1", channelId:TEST_IDS.parentChannelId, commandName:"task", options:{project:"research",mode:"discuss",request:"private work"}});
      expect(paperclip.wakeupCalls.some(x => x.agentId === agentId)).toBe(false);
    } finally { store.close(); }
  });
});
