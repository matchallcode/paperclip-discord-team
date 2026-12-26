import { EventEmitter } from "node:events";
import { WebSocketShardEvents as E } from "@discordjs/ws";
import { expect, it } from "vitest";
import { runCliStart } from "../src/cli.js";
import { TeamCoordinator } from "../src/coordinator.js";
import { DiscordGatewaySession } from "../src/discord-client.js";
import { StateStore } from "../src/store.js";
import { FakeDiscordPlatform } from "./helpers/fake-discord.js";
import { FakePaperclipServer } from "./helpers/fake-paperclip.js";
import { createTestConfig, createTestEnv } from "./helpers/fixtures.js";

class PendingManager extends EventEmitter {
  async connect(): Promise<void> { await new Promise<void>(() => {}); }
  async destroy() {}
}

it("R3: a REST-valid bot that never reached Gateway READY must not emit a recovery or backfill before delayed 4014", async () => {
  const config = createTestConfig(), env = createTestEnv();
  const discord = new FakeDiscordPlatform({ config });
  const store = new StateStore(":memory:");
  const coordinator = new TeamCoordinator({config, discord, store, env, paperclip:new FakePaperclipServer()});
  const managers: PendingManager[] = [];
  const logs:string[] = [];
  const running = await runCliStart({
    config, env, discord, store, coordinator, disablePollTimer:true,
    logger:{ log: x=>logs.push(String(x)), error:()=>{} },
    createGatewaySession: opts => new DiscordGatewaySession({
      ...opts, createWebSocketManager: () => {
        const manager = new PendingManager();
        if (opts.role === "paperclip") managers.push(manager);
        return manager;
      }
    })
  });
  try {
    const s = running.supervisor;
    managers[0]!.emit(E.Ready);
    await s.flushPendingCallbacks();
    managers[0]!.emit(E.Closed, 4014);
    await s.flushPendingCallbacks();
    expect(s.getManagementHealth().authFailed).toBe(true);
    logs.length = 0;
    let callbacks = 0;
    const backfill = coordinator.handleBotReconnect.bind(coordinator);
    coordinator.handleBotReconnect = async role => { callbacks++; return backfill(role); };
    const attempt = s.recoverManagementBot();
    await new Promise<void>(r => setImmediate(r));
    expect(managers).toHaveLength(2);
    const before = s.getManagementHealth().status;
    managers[1]!.emit(E.Closed, 4014);
    await s.flushPendingCallbacks();
    const outcome = await attempt;
    expect(s.getManagementHealth().authFailed).toBe(true);
    expect({onlineBeforeReady:before === "online", reported:outcome.recovered, callbacks,
      logged:logs.some(x=>x.includes("management_bot_recovered"))})
      .toEqual({onlineBeforeReady:false, reported:false, callbacks:0, logged:false});
  } finally {await running.stop();}
});
