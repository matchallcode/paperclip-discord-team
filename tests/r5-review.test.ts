import { expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";
function makeHarness(options?: {
    useHttpPaperclip?: boolean;
}) {
    const clock = createVirtualClock("2026-12-25T10:00:00.000Z");
    const config = createTestConfig();
    const env = createTestEnv({PAPERCLIP_HUMAN_OWNER_TOKEN:TEST_IDS.humanOwnerPersonalToken});
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const paperclip = options?.useHttpPaperclip
        ? new PaperclipHttpClient({
            baseUrl: config.paperclip.baseUrl,
            boardToken: TEST_IDS.boardToken,
            fetchImpl: fakePaperclip.createFetchHandler()
        })
        : fakePaperclip;
    const discord = new FakeDiscordPlatform({ config, now: clock.now });
    const store = new StateStore(":memory:");
    const coordinator = new TeamCoordinator({
        config,
        paperclip,
        discord,
        store,
        env,
        now: clock.now
    });
    return { clock, config, env, fakePaperclip, paperclip, discord, store, coordinator };
}
async function setup(mode = "develop") {
    const h = makeHarness();
    const task = await h.coordinator.handleInteraction({ kind: "command", interactionId: "ix-independent", interactionToken: "test-only", receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId, userId: TEST_IDS.ownerDiscordUserId, commandName: "task", options: { project: "demo", mode, request: "Example task" } });
    return { ...h, id: task.issueId!, thread: task.threadId! };
}

const actor = TEST_IDS.bots.codex;
const developer = TEST_IDS.bots.antigravity;

for (const scenario of ["verified", "missing", "ambiguous", "wrong-attempt", "wrong-actor", "predates", "lost-after-card", "wrong-commit", "wrong-run", "no-commit"] as const) {
  it("R5: formal review activity binding / " + scenario, async () => {
    const h = await setup();
    try {
      const p = h.fakePaperclip;
      p.submitDeveloperForReview(h.id, developer.agentId, "[share] base_sha=1111111 head_sha=aaaa111");
      p.submitReviewerDecision(h.id, actor.agentId, "approve",
        scenario === "wrong-commit" ? "[share] approved bbbb222" : scenario === "no-commit" ? "[share] LGTM" : "[share] reviewed commit aaaa111");
      const issue = p.issues.get(h.id)!;
      const state = issue.executionState!;
      state.completedStageIds = [issue.executionPolicy!.stages[0]!.id!];
      state.lastDecisionId = "decision-1";
      state.lastDecisionOutcome = "approved";
      p.commentsByIssue.get(h.id)!.at(-1)!.createdByRunId = "run-review";
      const event = {
        runId: scenario === "wrong-run" ? "other" : "run-review",
        action: "issue.updated",
        actorId: scenario === "wrong-actor" ? developer.agentId : actor.agentId,
        actorType: "agent",
        createdAt: scenario === "predates" ? "2026-12-24T09:00:00Z" : "2026-12-25T10:01:00Z",
        details: { executionState: {
          ...state, currentStageAttemptId: scenario === "wrong-attempt" ? "other" : state.currentStageAttemptId
        }}
      };
      const rows = scenario === "missing" ? [] : scenario === "ambiguous" ? [event, event] : [event];
      Object.assign(p, { listIssueActivity: async () => rows });
      await h.coordinator.syncThread(h.thread);
      await h.coordinator.drainOutbox();
      const cards = h.store.listOpenApprovalChallengesForIssue(h.id);
      const enabled = scenario === "verified" || scenario === "lost-after-card";
      expect(cards).toHaveLength(enabled ? 2 : 0);
      if (!enabled) return;
      const card = cards.find(c => c.action === "approve")!;
      expect(card.reviewedDecisionId).toBe("decision-1");
      if (scenario === "lost-after-card") rows.length = 0;
      const result = await h.coordinator.handleInteraction({
        kind: "component", interactionId: "ix-approve", interactionToken: "test-only",
        receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: h.thread,
        messageId: card.discordMessageId!, userId: TEST_IDS.ownerDiscordUserId,
        customId: "pdt:approval:" + card.nonce
      });
      expect(result.ok).toBe(scenario === "verified");
      expect(p.humanDecisions).toHaveLength(scenario === "verified" ? 1 : 0);
    } finally { h.store.close(); }
  });
}
