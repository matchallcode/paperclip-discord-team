import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { StateStore } from "../src/store.js";
import { PaperclipHttpClient } from "../src/paperclip-client.js";

it("R5: upgrading the d133e69 delegation table preserves historical bindings and pending intents across reopen", () => {
  const dir = mkdtempSync(join(tmpdir(), "pdt-r5-db-"));
  const path = join(dir, "bridge.db");
  try {
    const db = new DatabaseSync(path);
    try {
      db.exec(`CREATE TABLE delegated_child_tasks (
        root_issue_id TEXT NOT NULL, participant_agent_id TEXT NOT NULL,
        child_issue_id TEXT NOT NULL, company_id TEXT NOT NULL, project_id TEXT NOT NULL,
        mode TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        PRIMARY KEY (root_issue_id, participant_agent_id, child_issue_id)
      );
      INSERT INTO delegated_child_tasks VALUES
      ('root','old','child','company','project','discuss','active','2026-01-01','2026-01-01');`);
    } finally { db.close(); }
    for (const expected of ["reserved","existing_creating"]) {
      const store = new StateStore(path);
      try {
        expect(store.getActiveDelegatedChildTask("root","old")?.childIssueId).toBe("child");
        expect(store.reserveDelegatedChildIntent({
          rootIssueId:"root", participantAgentId:"new", delegationKey:"stable",
          companyId:"company", projectId:"project", mode:"discuss"
        }).outcome).toBe(expected);
      } finally { store.close(); }
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

it("R5: a Headless 409 retries the same operation with details.latestCommentId", async () => {
  const calls: unknown[] = [];
  const client = new PaperclipHttpClient({
    baseUrl:"http://127.0.0.1", boardToken:"test-only",
    fetchImpl:async (_url, init) => {
      expect(init?.method).toBe("POST");
      calls.push(JSON.parse(String(init?.body)));
      return calls.length === 1
        ? Response.json({error:"conflict",code:"stale_reply_cursor",details:{latestCommentId:"next"}},{status:409})
        : Response.json({id:"comment"},{status:201});
    }
  });
  const input = {body:"test", idempotencyKey:"same", afterCommentId:"before"};
  expect((await client.postComment("root",input)).id).toBe("comment");
  expect(calls).toEqual([input,{...input,afterCommentId:"next"}]);
});
