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

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

async function duringRecovery(
  check: (h: {
    supervisor: Awaited<ReturnType<typeof runCliStart>>["supervisor"];
    managers: PendingManager[];
    backfills: string[];
  }) => Promise<void>
) {
  const config = createTestConfig();
  const env = createTestEnv();
  const discord = new FakeDiscordPlatform({ config });
  const store = new StateStore(":memory:");
  const coordinator = new TeamCoordinator({
    config, discord, store, env, paperclip: new FakePaperclipServer()
  });
  const managers: PendingManager[] = [];
  const backfills: string[] = [];
  const running = await runCliStart({
    config, env, discord, store, coordinator, disablePollTimer: true,
    logger: { log() {}, error() {} },
    createGatewaySession: opts => new DiscordGatewaySession({
      ...opts,
      createWebSocketManager: () => {
        const manager = new PendingManager();
        if (opts.role === "paperclip") managers.push(manager);
        return manager;
      }
    })
  });
  const { supervisor } = running;
  try {
    managers[0]!.emit(E.Ready);
    await supervisor.flushPendingCallbacks();
    managers[0]!.emit(E.Closed, 4014);
    await supervisor.flushPendingCallbacks();
    expect(supervisor.getManagementHealth().authFailed).toBe(true);
    const reconnect = coordinator.handleBotReconnect.bind(coordinator);
    coordinator.handleBotReconnect = role => {
      backfills.push(role);
      return reconnect(role);
    };
    await check({ supervisor, managers, backfills });
  } finally {
    await running.stop();
  }
}

it("R5: concurrent retries share one handshake and ignore superseded sessions", () =>
  duringRecovery(async ({supervisor, managers, backfills}) => {
    const old = supervisor.recoverManagementBot();
    await turn();
    const replacement = supervisor.recoverManagementBot({token: "r5-dummy-rotated"});
    const other = supervisor.recoverManagementBot({token: "r5-dummy-rotated"});
    await turn();
    expect(managers).toHaveLength(3);
    managers[1]!.emit(E.Ready);
    managers[1]!.emit(E.Closed, 4014);
    await supervisor.runPollTick();
    expect(backfills).toEqual([]);
    managers[2]!.emit(E.Resumed);
    expect((await old).recovered).toBe(false);
    expect((await replacement).recovered).toBe(true);
    expect((await other).recovered).toBe(true);
    expect(backfills).toEqual(["paperclip"]);
  }));

it.each([1006, 4014])("R5: close %i supersedes READY before recovery commits", code =>
  duringRecovery(async ({supervisor, managers, backfills}) => {
    const recovery = supervisor.recoverManagementBot();
    await turn();
    await supervisor.runPollTick();
    managers[1]!.emit(E.Ready);
    managers[1]!.emit(E.Closed, code);
    expect((await recovery).recovered).toBe(false);
    managers[1]!.emit(E.Resumed);
    await supervisor.flushPendingCallbacks();
    expect(supervisor.getManagementHealth().status).not.toBe("online");
    if (code === 4014) expect(supervisor.getManagementHealth().reconnectSuppressed).toBe(true);
    expect(backfills).toEqual([]);
  }));

it("tracks new READY sessions without treating a successful RESUMED replay as a gap", () => {
  const manager = new PendingManager();
  const session = new DiscordGatewaySession({
    role: "paperclip",
    token: "offline",
    hasMessageContentIntent: true,
    createWebSocketManager: () => manager
  });
  session.start();
  try {
    manager.emit(E.Ready);
    expect(session.readyGeneration).toBe(1);
    manager.emit(E.Resumed);
    expect(session.readyGeneration).toBe(1);
    manager.emit(E.Ready);
    expect(session.readyGeneration).toBe(2);
  } finally {
    session.stop();
  }
});
