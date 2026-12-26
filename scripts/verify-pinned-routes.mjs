// Run only against an existing offline, dependency-ready checkout. No production imports.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";

const pin = "f5ed6c430eaae358e0312eaaebfc5c9ea036c9d7";
if (!process.argv[2]) throw Error("Usage: node scripts/verify-pinned-routes.mjs <paperclip-v2026.1221.0>");
const root = realpathSync(process.argv[2]);
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
assert.equal(git("rev-parse","HEAD"),pin);
assert.equal(git("status","--porcelain","--untracked-files=no"),"","Use a clean upstream checkout");
const dir = mkdtempSync(join(tmpdir(), "pdt-routes-"));
try {
  // Create scratch copies of the fixtures only. Reuse upstream modules and official isolated test setup.
  const server = join(dir, "server");
  const tests = join(server, "src", "__tests__");
  mkdirSync(tests, {recursive:true});
  for (const file of ["tsconfig.base.json","packages","node_modules","server/node_modules","server/package.json","server/tsconfig.json","server/vitest.config.ts"]) {
    symlinkSync(join(root,file),join(dir,file));
  }
  for (const sub of ["server/src","server/src/__tests__"]) {
    for (const file of readdirSync(join(root,sub))) {
      if (file !== "__tests__" && file !== "setup-supertest.ts") symlinkSync(join(root,sub,file),join(dir,sub,file));
    }
  }
  // Supertest 7.3.2 resolves serverAddress asynchronously. The old upstream test shim
  // appends "undefined" to the URL on this release. Keep all test isolation setup.
  const setup = readFileSync(join(root,"server/src/__tests__/setup-supertest.ts"),"utf8");
  const start = setup.indexOf("if (!SupertestTest.prototype.__paperclipLoopbackPatched)");
  const end = setup.indexOf("beforeEach(async",start);
  assert.ok(start>0 && end>start);
  writeFileSync(join(tests,"setup-supertest.ts"),setup.slice(0,start)+setup.slice(end));
  const inject = (source, name, extra) => {
    const fixture = readFileSync(join(tests,source+".test.ts"),"utf8");
    if(name === "pdt-comments") extra = "\n  if (!embeddedPostgresSupport.supported) throw Error('Embedded PostgreSQL required');\n" + extra;
    const firstTest = fixture.indexOf("\n  it(");
    assert.ok(firstTest > 0);
    writeFileSync(join(tests,name+".test.ts"),fixture.slice(0,firstTest).replace("describeEmbeddedPostgres(\"headless", "describe(\"headless")+extra+"\n});\n");
  };
  inject("issue-assigned-backlog-contract-routes","pdt-child",`
  it("ignores the idempotency header and queues an assigned todo child", async () => {
    await request(await createApp()).post("/api/issues/parent-1/children")
      .set("Idempotency-Key","pdt-test-only")
      .send({title:"PDT",assigneeAgentId,status:"todo"}).expect(201);
    expect(mockIssueService.createChild).toHaveBeenCalledTimes(1);
    expect(mockIssueService.createChild.mock.calls[0][1]).not.toHaveProperty("idempotencyKey");
    expect(mockWakeup).toHaveBeenCalledTimes(1);
    expect(mockWakeup).toHaveBeenCalledWith(assigneeAgentId,expect.objectContaining({reason:"issue_assigned"}));
  });
  `);
  inject("headless-channels-schemas-batch","pdt-comments",`
  it("deduplicates keyed replies and returns nested stale cursor evidence", async () => {
    const app = createLocalApp();
    const thread = await request(app).post("/api/companies/"+companyId+"/channels/posts")
      .send({channel:"general",text:"PDT"}).expect(201);
    const url="/api/issues/"+thread.body.identifier+"/comments";
    const body={body:"hello", labels:{pdt_source:"discord_human"}, idempotencyKey:"pdt-test-only"};
    const first=await request(app).post(url).send(body).expect(201);
    const second=await request(app).post(url).send(body).expect(200);
    expect(second.body.id).toBe(first.body.id);
    const stale=await request(app).post(url).send({body:"late",afterCommentId:"none"}).expect(409);
    expect(stale.body.code).toBe("stale_reply_cursor");
    expect(stale.body.details.latestCommentId).toBe(first.body.id);
  });
  it("passes canonical-only requests to the next router", async()=>{
    const app=createLocalApp();
    app.post("/api/issues/:id/comments",(_req,res)=>res.sendStatus(202));
    const thread=await request(app).post("/api/companies/"+companyId+"/channels/posts")
      .send({channel:"general",text:"PDT"}).expect(201);
    await request(app).post("/api/issues/"+thread.body.identifier+"/comments")
      .send({body:"canonical",clientRequestId:randomUUID()}).expect(202);
  });
  `);
  const result = spawnSync(join(root,"server/node_modules/.bin/vitest"),["run","pdt-child.test.ts","pdt-comments.test.ts","--reporter=verbose","--no-cache"], {
    cwd:server,stdio:"inherit",env:{PATH:process.env.PATH,HOME:dir,TMPDIR:dir,CI:"1",NO_COLOR:"1"}
  });
  if(result.error) throw result.error;
  process.exitCode=result.status??1;
} finally {
  rmSync(dir,{recursive:true,force:true});
}
