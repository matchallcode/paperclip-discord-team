import { expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";

async function setup() {
  const config = createTestConfig();
  const clock = createVirtualClock("2026-12-25T10:00:00.000Z");
  const discord = new FakeDiscordPlatform({config, now: clock.now});
  const paperclip = new FakePaperclipServer({now: clock.now});
  const store = new StateStore(":memory:");
  const coordinator = new TeamCoordinator({
    config, discord, paperclip, store, env: createTestEnv(), now: clock.now
  });
  const task = await coordinator.handleInteraction({
    kind: "command", commandName: "task", interactionId: "ix-r5-out", interactionToken: "test-only",
    userId: TEST_IDS.ownerDiscordUserId, receivedByBot: "paperclip",
    channelId: TEST_IDS.parentChannelId, guildId: TEST_IDS.guildId,
    options: {project: "demo", mode: "develop", request: "Check outbound boundaries"}
  });
  const root = paperclip.issues.get(task.issueId!)!;
  const thread = task.threadId!;
  const add = (text: string, issueId = root.id) => paperclip.addServerComment(issueId,{
    authorAgentId: TEST_IDS.bots.codex.agentId, body: "[share] "+text
  });
  const move = () => {root.projectId = "00000000-0000-4000-8000-000000000399"};
  return {root, thread, discord, paperclip, coordinator, store, move, add};
}

it("R5: moving the project during the first send stops later sends in the same pass", async()=>{
  const h=await setup();
  try {
    h.add("first");
    h.add("second");
    await h.coordinator.syncThread(h.thread);
    const post=h.discord.postMessage.bind(h.discord);
    vi.spyOn(h.discord,"postMessage").mockImplementationOnce(async(...args)=>{
      const msg=await post(...args);
      h.move();
      return msg;
    });
    expect((await h.coordinator.drainOutbox()).sent).toBe(1);
    expect(h.store.listOutboxForThread(h.thread).map(r=>r.status)).toEqual(["sent","scope_mismatch"]);
  } finally {h.store.close()}
});

it("R5: reparented child loses access to its original root even in the same project", async()=>{
  const h=await setup();
  try {
    const sub=h.paperclip.createSubtask({rootIssueId:h.root.id,title:"child",assigneeAgentId:TEST_IDS.bots.codex.agentId});
    h.add("child report", sub.id);
    await h.coordinator.syncThread(h.thread);
    const moved=h.paperclip.issues.get(sub.id)!;
    moved.parentId="00000000-0000-4000-a000-000000000010";
    moved.ancestors=[];
    expect((await h.coordinator.drainOutbox()).sent).toBe(0);
    expect(h.store.listOutboxForThread(h.thread).map(r=>r.status)).toEqual(["scope_mismatch"]);
  } finally {h.store.close()}
});

it("R5: an outage while checking a row keeps ordering and permits a single retry", async()=>{
  const h=await setup();
  try {
    h.add("first");
    h.add("second");
    await h.coordinator.syncThread(h.thread);
    vi.spyOn(h.paperclip,"getIssue").mockRejectedValueOnce(new Error("unavailable"));
    expect((await h.coordinator.drainOutbox()).sent).toBe(0);
    expect((await h.coordinator.drainOutbox()).sent).toBe(2);
    expect((await h.coordinator.drainOutbox()).sent).toBe(0);
  } finally {h.store.close()}
});

it("R5: a move during the comments request leaves the page uncommitted", async()=>{
  const h=await setup();
  try {
    h.add("must not enter local outbox");
    const list=h.paperclip.listComments.bind(h.paperclip);
    vi.spyOn(h.paperclip,"listComments").mockImplementationOnce(async(...args)=>{
      h.move();
      return list(...args);
    });
    await h.coordinator.syncThread(h.thread);
    expect(h.store.listOutboxForThread(h.thread)).toHaveLength(0);
    expect(h.store.getIssueCursor(h.root.id)?.lastCommentId).toBeFalsy();
  } finally {h.store.close()}
});

it("R5: an edit failure after a move cannot trigger a fallback delete in the old thread",async()=>{
  const h=await setup();
  try {
    const comment=h.add("will be retracted");
    await h.coordinator.syncThread(h.thread);
    await h.coordinator.drainOutbox();
    h.paperclip.deleteServerComment(h.root.id,comment.id);
    const edit=vi.spyOn(h.discord,"editMessage").mockImplementationOnce(async()=>{
      h.move();
      throw new Error("cannot edit");
    });
    const remove=vi.spyOn(h.discord,"deleteMessage");
    await h.coordinator.syncThread(h.thread,{forceRescan:true});
    expect(edit).toHaveBeenCalledOnce();
    expect(remove).not.toHaveBeenCalled();
  } finally {h.store.close()}
});
