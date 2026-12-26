import { expect, it, vi } from "vitest";
import { TeamCoordinator } from "../src/coordinator.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv, createVirtualClock, TEST_IDS } from "./helpers/fixtures.js";
function makeHarness(options?: {
    useHttpPaperclip?: boolean; transport?: (base:typeof fetch)=>typeof fetch;
}) {
    const clock = createVirtualClock("2026-12-25T10:00:00.000Z");
    const config = createTestConfig();
    const env = createTestEnv();
    const fakePaperclip = new FakePaperclipServer({ now: clock.now });
    const paperclip = options?.useHttpPaperclip
        ? new PaperclipHttpClient({
            baseUrl: config.paperclip.baseUrl,
            boardToken: TEST_IDS.boardToken,
            fetchImpl: (options.transport ?? (base=>base))(fakePaperclip.createFetchHandler())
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
type Harness = Awaited<ReturnType<typeof setup>>;
function reply(h: Harness, content: string, mention = false) {
    const message = h.discord.seedMessageInChannel({
        id: h.discord.nextSnowflake(),
        channelId: h.thread,
        guildId: TEST_IDS.guildId,
        content: mention ? "<@" + actor.userId + "> " + content : content,
        author: { id: TEST_IDS.ownerDiscordUserId, username: "Owner", bot: false },
        mentions: mention ? [{ id: actor.userId, username: "Codex", bot: true }] : [],
        timestamp: h.clock.nowIso()
    });
    return h.coordinator.handleInboundMessage({
        message, receivedByBot: "paperclip", receiverHasMessageContentIntent: true
    });
}

// v2026.1221.0 POST /issues/:id/children does not consume Idempotency-Key.
// Emulate only this difference from FakePaperclipServer, then drop the first response.
for (const useFakeHeader of [true,false]) it("R4: child committed but response lost must not create a second child for the same participant, fake header support="+useFakeHeader,async()=>{
    let lost=false;
    const h=makeHarness({useHttpPaperclip:true,transport:base=>async(url,init)=>{
        if(!String(url).endsWith("/children")||init?.method!=="POST") return base(url,init);
        const headers=new Headers(init.headers);
        if(!useFakeHeader) headers.delete("Idempotency-Key");
        const result=await base(url,{...init,headers});
        if(result.ok && JSON.parse(String(init.body)).assigneeAgentId===actor.agentId&&!lost){
            lost=true;
            throw new Error("timeout after child creation");
        }
        return result;
    }});
    h.fakePaperclip.deferConcurrentExecutionOnSameIssue=true;
    try {
        await h.coordinator.handleInteraction({ kind: "command", interactionId: "ix-independent", interactionToken: "test-only", receivedByBot: "paperclip", guildId: TEST_IDS.guildId, channelId: TEST_IDS.parentChannelId, userId: TEST_IDS.ownerDiscordUserId, commandName: "task", options: { project: "demo", mode:"discuss", request: "Example task" } });
        expect(lost).toBe(true);
        const id=[...h.fakePaperclip.issues.keys()][0]!;
        const thread=[...h.discord.threads.keys()][0]!;
        const children=()=>[...h.fakePaperclip.issues.values()].filter(i=>i.parentId===id&&i.assigneeAgentId===actor.agentId);
        expect(children()).toHaveLength(1);
        await h.coordinator.recoverOnStartup();
        await reply({...h,id,thread},"follow up",true);
        expect(children().map(c=>c.id)).toHaveLength(1);
    } finally {h.store.close();}
});
