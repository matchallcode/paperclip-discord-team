import { expect, test } from "vitest";
import { normalizeWireDiscordMessage } from "../src/discord-client.js";

const guild_id = "1100000000000000001", channel_id = "1100000000000000002";
const author = { id: "1100000000000000003", bot: true };
const target = { id: "1100000000000000004", channel_id, author, content: "not part of the prompt" };
const ref = { message_id: target.id, channel_id };
const reply = {
  id: "1100000000000000005", channel_id, guild_id, type: 19,
  author: { id: "1100000000000000006" }, content: "continue",
  message_reference: ref, referenced_message: target
};

test("normalizes a genuine bot reply independently of the reply ping or quoted text", () => {
  for (const mentions of [[], [author]]) {
    const result = normalizeWireDiscordMessage({ ...reply, mentions });
    expect(result.verifiedReplyAuthorId).toBe(author.id);
    expect(result.mentions).toHaveLength(mentions.length);
    expect(result.content).toBe("continue");
    expect(JSON.stringify(result)).not.toContain(target.content);
  }
  expect(normalizeWireDiscordMessage({
    ...reply, message_reference: { ...ref, guild_id, type: 0 },
    referenced_message: { ...target, guild_id, type: 19, message_reference: { type: 0 } }
  }).verifiedReplyAuthorId).toBe(author.id);
});

test("rejects absent, deleted, mismatched, forwarded and non-bot replies even with a ping", () => {
  const bad: Record<string, unknown>[] = [
    { type: 0 }, { message_reference: null }, { referenced_message: null },
    { id: target.id }, { id: "1100000000000000000" }, { id: "bad" },
    { webhook_id: guild_id }, { author }, { author: { system: true } },
    { message_snapshots: [{}] }, { flags: 16384 },
    ...[{ type: 1 }, { message_id: guild_id }, { channel_id: guild_id }, { guild_id: channel_id }]
      .map(change => ({ message_reference: { ...ref, ...change } })),
    ...[{ id: guild_id }, { channel_id: guild_id }, { guild_id: channel_id }, { webhook_id: guild_id },
      { author: null }, { author: { ...author, system: true } }, { author: { ...author, bot: false } },
      { author: { ...author, bot: "true" } }, { author: { ...author, id: "bad" } }, { type: 6 },
      { message_snapshots: [{}] }, { flags: 16384 }, { message_reference: { type: 1 } }]
      .map(change => ({ referenced_message: { ...target, ...change } }))
  ];
  for (const change of bad) {
    const result = normalizeWireDiscordMessage({ ...reply, mentions: [author], ...change });
    expect(result.verifiedReplyAuthorId, JSON.stringify(change)).toBeUndefined();
  }
});
