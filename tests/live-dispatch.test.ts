import { expect,it } from "vitest";
import { PaperclipHttpClient, StateStore, TeamCoordinator } from "../src/index.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { createTestConfig,createTestEnv,TEST_IDS } from "./helpers/fixtures.js";

it("recognizes pinned runId records and excludes completed runs",async()=>{
  const client = new PaperclipHttpClient({baseUrl:"http://127.0.0.1",boardToken:"test",
    fetchImpl:async()=>Response.json([{runId:"a",agentId:"b",status:"running"},{runId:"c",status:"succeeded"}])});
  expect(await client.listActiveIssueRuns("issue")).toMatchObject([{id:"a",agentId:"b",issueId:"issue"}]);
});
for (const mode of ["review","discuss"]) it("does not wake the root after assigned promotion or split dispatch: "+mode,async()=>{
 const config=createTestConfig(),now=()=>new Date();
 config.projects.demo!.separateDiscussionTasks=true;
 const server=new FakePaperclipServer({now});
 const client=new PaperclipHttpClient({baseUrl:config.paperclip.baseUrl,boardToken:TEST_IDS.boardToken,fetchImpl:server.createFetchHandler()});
 const store=new StateStore(":memory:");
 try{
 const c=new TeamCoordinator({config,env:createTestEnv(),paperclip:client,discord:new FakeDiscordPlatform({config,now}),store});
 const task=await c.handleInteraction({kind:"command",interactionId:"live-contract-"+mode,interactionToken:"test",receivedByBot:"paperclip",guildId:TEST_IDS.guildId,channelId:TEST_IDS.parentChannelId,userId:TEST_IDS.ownerDiscordUserId,commandName:"task",options:{mode,project:"demo",request:"Test discussion"}});
 expect(task.ok).toBe(true);
 const children=await server.listChildIssues(task.issueId!,TEST_IDS.companyId);
 expect(children).toHaveLength(mode==="discuss"?2:0);
 expect(server.assigneePatchCalls.filter(r=>r.issueId===task.issueId)).toHaveLength(0);
 if(mode==="review")expect(server.httpRequests.filter(r=>r.url.endsWith("/wakeup"))).toHaveLength(0);
 else expect(new Set(children.map(x=>x.assigneeAgentId))).toEqual(new Set(config.projects.demo!.allowedAgentIds));
 } finally {store.close()}
});
