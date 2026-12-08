import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import plugin from "../dist/index.js";
import { normalizeV1Snapshot, setupV1Adapter } from "../dist/adapters/opencode/v1.js";

const id = "ses_main";
const user = (messageId, text) => ({
  info: { id: messageId, sessionID: id, role: "user", agent: "build", time: { created: 1 } },
  parts: [{ type: "text", text }],
});
const answer = (parentID, finish, error?) => ({
  info: { id: "answer-" + parentID, sessionID: id, role: "assistant", parentID, time: { created: 2, completed: 3 }, finish, error },
  parts: [{ type: "text", text: "Checked result" }],
});

test("v1 transcript associates interleaved responses by parent and excludes private or reverted parts", () => {
  const first = user("first", "Fix the migration");
  first.parts.push({ type: "text", text: "hidden", ignored: true }, { type: "text", text: "hidden", synthetic: true });
  const done = answer("first", "stop");
  done.parts.push({ type: "reasoning", text: "hidden" }, { type: "tool", callID: "check", tool: "bash",
    state: { status: "completed", input: { command: "npm test" }, output: "12 passed", metadata: { detail: "hidden" } } });
  const snapshot = normalizeV1Snapshot({ id, directory: "/project", revert: { messageID: "undo" } }, [
    first, user("second", "Next task"), done, answer("second", "tool-calls"),
    { ...done, info: { ...done.info, id: "foreign", sessionID: "other" }, parts: [{ type: "text", text: "hidden" }] },
    user("undo", "hidden"), user("after-undo", "hidden"),
  ]);
  assert.deepEqual(snapshot.messages.map(m => m.id), ["first", "answer-first", "second", "answer-second"]);
  assert.deepEqual(snapshot.taskBoundaries, [
    { messageId: "first", executionCompleted: true, terminal: "unknown" },
    { messageId: "second", executionCompleted: false, terminal: "unknown" },
  ]);
  assert.deepEqual(snapshot.messages[1].tools, [
    { id: "check", name: "bash", status: "completed", input: { command: "npm test" }, output: "12 passed" },
  ]);
  assert.doesNotMatch(JSON.stringify(snapshot), /hidden/);
  for (const [name, terminal] of [["MessageAbortedError", "interrupted"], ["APIError", "failure"]]) {
    const stopped = normalizeV1Snapshot({ id }, [first, answer("first", undefined, { name })]);
    assert.equal(stopped.terminal, terminal);
    assert.equal(stopped.executionCompleted, false);
  }
});

async function host(t) {
  const root = await mkdtemp(path.join(tmpdir(), "autoskill-v1-adapter-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = await realpath(root);
  const row = user("msg_user", "Run verification");
  const input = { directory, client: { session: {
    async get({ path, query }) {
      assert.equal(query.directory, directory);
      return { data: { id: path.id, directory, ...(path.id === "child" ? { parentID: id } : {}) } };
    },
    async messages({ path, query }) {
      assert.equal(path.id, id); assert.equal(query.directory, directory);
      return { data: [row, answer(row.info.id, "stop")] };
    },
  } } };
  return { row, input, ctx: { sessionID: id, agent: "build", abort: new AbortController().signal } };
}

test("both loader contracts are present and v1 tools work without a reviewer", async t => {
  const { input, ctx } = await host(t);
  const oldState = process.env.AUTOSKILL_STATE_HOME;
  process.env.AUTOSKILL_STATE_HOME = path.join(input.directory, "private-state");
  assert.equal(typeof plugin.setup, "function");
  try {
    const hooks = await plugin.server(input, {});
    try {
      assert.equal(typeof hooks["chat.message"], "function");
      const status = JSON.parse(await hooks.tool.autoskill_status.execute({}, ctx));
      assert.equal(status.reuse.capabilities.supported, true);
      assert.deepEqual(status.capabilities.missing, ["model_backend_unconfigured"]);
      assert.equal(JSON.parse(await hooks.tool.autoskill_review.execute({}, ctx)).reasonCode, "model_backend_unconfigured");
      assert.equal(typeof hooks.tool.autoskill_search.execute, "function");
    } finally { await hooks.dispose(); }
  } finally {
    if (oldState === undefined) delete process.env.AUTOSKILL_STATE_HOME;
    else process.env.AUTOSKILL_STATE_HOME = oldState;
  }
});

test("v1 reports an absent snapshot API while retaining supported reuse", async t => {
  const { input, ctx } = await host(t);
  delete input.client.session.messages;
  const hooks = await setupV1Adapter(input, { reviewer: { type: "openai-compatible", model: "fixture", baseUrl: "http://localhost/v1" },
    globalStateDirectory: path.join(input.directory, "private-state") });
  try {
    const status = JSON.parse(await hooks.tool.autoskill_status.execute({}, ctx));
    assert.deepEqual(status.capabilities, { hostVersion: "v1", supported: false, missing: ["session.messages"] });
    assert.equal(status.reuse.capabilities.supported, true);
    assert.equal(JSON.parse(await hooks.tool.autoskill_review.execute({}, ctx)).reasonCode, "host_api_unavailable");
  } finally { await hooks.dispose(); }
});

test("v1 callbacks use wrapped SDK results, scoped transient reuse and one shutdown", async t => {
  const { input, row, ctx } = await host(t);
  const scheduled = [], prepared = [], reviews = [];
  let port, disposed = 0;
  const hooks = await setupV1Adapter(input, { reviewer: { type: "openai-compatible", model: "fixture", baseUrl: "http://localhost/v1" } }, p => {
    port = p;
    return {
      schedule(...args) { scheduled.push(args); }, async review(...args) { reviews.push(args); return { status: "skipped" }; },
      async prepareReuse(args) { prepared.push(args); }, async reuseContext() { return { text: "fixture skill", candidateIds: [] }; },
      async searchReuse() { return { status: "found" }; }, async status() { return { enabled: true }; },
      async dispose() { disposed++; },
    };
  });
  t.after(() => hooks.dispose());
  const send = (type, properties) => hooks.event({ event: { type, properties } });
  const first = await port.snapshot(id, "idle");
  assert.equal(first.messages[0].text, "Run verification");
  await hooks["chat.message"]({ sessionID: id }, { message: row.info, parts: row.parts });
  assert.equal(prepared[0].text, "Run verification");
  await hooks["chat.message"]({ sessionID: "child" }, { message: { ...row.info, sessionID: "child" }, parts: row.parts });
  assert.equal(prepared.length, 1);
  const search = () => hooks.tool.autoskill_search.execute({ query: "verification" }, ctx).then(JSON.parse);
  assert.equal((await search()).reasonCode, "task_context_missing");
  for (let i = 0; i < 2; i++) await hooks["experimental.chat.messages.transform"]({}, { messages: [row] });
  assert.deepEqual(row.parts.map(item => item.text), ["Run verification", "fixture skill"]);
  assert.equal(row.parts[1].synthetic, true);
  assert.equal((await search()).status, "found");
  await send("session.deleted", { info: { id } });
  assert.equal((await search()).reasonCode, "task_context_missing");
  await send("session.idle", { sessionID: id });
  await send("session.error", { sessionID: id, error: { name: "MessageAbortedError" } });
  await send("session.error", { sessionID: id, error: { name: "APIError" } });
  assert.deepEqual(scheduled, [[id, "idle"], [id, "interrupted"], [id, "failure"]]);
  assert.equal(JSON.parse(await hooks.tool.autoskill_review.execute({ dryRun: true }, ctx)).status, "skipped");
  assert.deepEqual([reviews[0][0], reviews[0][1], reviews[0][3]], [id, false, true]);
  await send("server.instance.disposed", { directory: input.directory });
  await hooks.dispose();
  await send("session.idle", { sessionID: id });
  assert.equal(disposed, 1);
  assert.equal(scheduled.length, 3);
});
