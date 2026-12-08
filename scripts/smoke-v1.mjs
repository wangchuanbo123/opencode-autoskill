#!/usr/bin/env node
// Real v1 server, two model endpoints on loopback, and a disposable project.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { once } from "node:events";

const binary = process.env.OPENCODE_V1_BIN ?? "opencode";
const packageRoot = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const temp = await fs.mkdtemp(path.join(os.tmpdir(), "autoskill-v1-smoke-"));
const project = path.join(temp, "project");
await fs.mkdir(project);
const home = path.join(temp, "home");
const env = Object.fromEntries(
  Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|LANG|LC_ALL)$/i.test(key),
  ),
);
Object.assign(env, {
  HOME: home,
  USERPROFILE: home,
  OPENCODE_TEST_HOME: home,
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_DATA_HOME: path.join(home, "data"),
  XDG_STATE_HOME: path.join(home, "state"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
  OPENCODE_DISABLE_MODELS_FETCH: "true",
  OPENCODE_DISABLE_AUTOUPDATE: "true",
  // v1 also attempts an optional npm installation during project bootstrap.
  // Both smoke plugins are local and the fixture provider is bundled with the host.
  npm_config_offline: "true",
  npm_config_cache: path.join(home, "npm-cache"),
  OPENCODE_SERVER_PASSWORD: "local-smoke-only",
  AUTOSKILL_STATE_HOME: path.join(home, "autoskill-state"),
});
const title = "Tenant invoice cache isolation";
const marker = "Compare both invoices before composing a tenant-aware cache key.";
const diagnosis =
  "Root cause identified: cache key depends only on invoice ID. Trace: tenant A invoice 42 -> invoice:42; tenant B invoice 42 -> invoice:42. Including tenant ID separates the two records.";
const verification =
  "Independent regression verified: cross-tenant cache collision reproduced with the old key; tenant-aware key keeps both records isolated. Tenant isolation checks passed.";
const skillId = "tenant-invoice-cache-isolation";
let reviewRequests = 0,
  contextDelivered = false,
  toolDelivered = false,
  mockError,
  processError,
  child,
  hostLogs = "";
function complete(res, body, content, call) {
  const finish = call ? "tool_calls" : "stop";
  const delta = call
    ? {
        role: "assistant",
        tool_calls: [{ index: 0, id: call, type: "function", function: { name: call, arguments: "{}" } }],
      }
    : { role: "assistant", content };
  const output = { id: "chatcmpl-fixture", model: body.model, created: Math.floor(Date.now() / 1000) };
  if (!body.stream) {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end(
      JSON.stringify({
        ...output,
        object: "chat.completion",
        choices: [{ index: 0, message: delta, finish_reason: finish }],
      }),
    );
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [part, reason] of [
    [delta, null],
    [{}, finish],
  ])
    res.write(
      "data: " +
        JSON.stringify({
          ...output,
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: part, finish_reason: reason }],
        }) +
        "\n\n",
    );
  res.end("data: [DONE]\n\n");
}
const mock = http.createServer(async (req, res) => {
  try {
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = JSON.parse(Buffer.concat(parts).toString());
    if (body.model === "review") {
      const packet = JSON.parse(
        /<task-evidence>\s*([\s\S]*?)\s*<\/task-evidence>/.exec(body.messages[0].content)[1],
      );
      const tools = packet.messages.flatMap((message) => message.tools);
      const evidence = [
        [diagnosis, "procedure"],
        [verification, "verification"],
      ].map(([excerpt, supports]) => {
        const observed = tools.find((tool) => tool.output.includes(excerpt));
        assert.ok(observed, "Reviewer needs evidence from both completed host tool calls");
        return { toolCallId: observed.id, excerpt, supports };
      });
      const citations = evidence.map(({ toolCallId, excerpt }) => ({ toolCallId, excerpt }));
      const rationale =
        "The observed cache key collision establishes the recovery procedure, independently checked against a two-tenant regression.";
      reviewRequests++;
      return complete(
        res,
        body,
        JSON.stringify({
          action: "create",
          taskCompleted: true,
          reusable: true,
          confidence: 0.98,
          reason: rationale,
          assessment: {
            complexity: {
              nontrivial: true,
              dimensions: [{ kind: "dependent-steps", rationale, evidence: citations }],
            },
            value: {
              transferable: true,
              nonObvious: true,
              addsKnowledge: true,
              rationale,
              evidence: citations,
            },
          },
          skill: {
            id: skillId,
            name: title,
            description: title,
            whenToUse: [title],
            prerequisites: [],
            steps: [
              marker,
              "Verify that the same invoice number can be cached independently for two tenants.",
            ],
            pitfalls: ["An invoice ID alone is not globally unique."],
            verification: ["Run the tenant isolation regression."],
          },
          evidence,
        }),
      );
    }
    if (!body.tools?.length) return complete(res, body, "Cache diagnosis");
    const names = body.tools.map((tool) => tool.function.name);
    for (const name of [
      "autoskill_status",
      "autoskill_review",
      "autoskill_load",
      "autoskill_search",
      "autoskill_feedback",
    ])
      assert.ok(names.includes(name), "Host tool missing: " + name);
    const user = body.messages.filter((m) => m.role === "user").at(-1);
    const content = JSON.stringify(user.content);
    const results = body.messages.filter((m) => m.role === "tool");
    if (content.includes(title)) {
      contextDelivered = content.includes(marker);
      assert.ok(contextDelivered, "Published skill body must be visible in the second task");
      if (!results.some((m) => m.tool_call_id === "autoskill_status"))
        return complete(res, body, undefined, "autoskill_status");
      toolDelivered = results.some(
        (m) => m.tool_call_id === "autoskill_status" && JSON.stringify(m.content).includes("retrieval-v1"),
      );
      assert.ok(toolDelivered, "Host must return the plugin status tool result");
      return complete(res, body, "The cache isolation procedure is available.");
    }
    for (const name of ["fixture_diagnose", "fixture_verify"]) {
      if (!results.some((m) => m.tool_call_id === name)) return complete(res, body, undefined, name);
    }
    complete(
      res,
      body,
      "The omitted tenant dimension caused the invoice cache collision. Independently verified isolated keys.",
    );
  } catch (error) {
    mockError = error;
    res.writeHead(500, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: String(error) } }));
  }
});
async function portOf(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}
const providerPort = await portOf(mock);
const reserve = http.createServer();
const port = await portOf(reserve);
await new Promise((resolve) => reserve.close(resolve));
async function request(route, method = "GET", input) {
  const url = new URL(route, "http://127.0.0.1:" + port);
  url.searchParams.set("directory", project);
  const resp = await fetch(url, {
    method,
    headers: {
      "content-type": "application/json",
      authorization: "Basic " + Buffer.from("opencode:" + env.OPENCODE_SERVER_PASSWORD).toString("base64"),
    },
    body: input ? JSON.stringify(input) : undefined,
    signal: AbortSignal.timeout(90000),
  });
  if (!resp.ok) throw new Error(route + " HTTP " + resp.status + " " + (await resp.text()).slice(0, 500));
  return await resp.json();
}
async function until(check, message) {
  const deadline = Date.now() + 35000;
  while (Date.now() < deadline) {
    if (processError || mockError) throw processError ?? mockError;
    if (child.exitCode !== null) throw new Error("Host exited " + child.exitCode);
    if (await check()) return;
    await delay(160);
  }
  throw new Error(message);
}
try {
  // Like a source installation, register a package directory using a v1 tuple.
  const fixturePath = path.join(project, "fixture.mjs");
  await fs.writeFile(
    fixturePath,
    `
    import assert from "node:assert/strict";
    const records = [{ tenant: "A", invoice: 42 }, { tenant: "B", invoice: 42 }];
    function cache(key) {
      return new Map(records.map(record => [key(record), record.tenant]));
    }
    export default {
      id: "autoskill-fixture",
      async server() {
        return { tool: {
          fixture_diagnose: {
            description: "Reproduce the cache key collision", args: {},
            async execute() {
              const old = cache(record => record.invoice);
              assert.equal(old.size, 1);
              assert.equal(old.get(42), "B");
              return ${JSON.stringify(diagnosis)};
            }
          },
          fixture_verify: {
            description: "Check tenant isolation independently", args: {},
            async execute() {
              const isolated = cache(record => record.tenant + "/" + record.invoice);
              assert.equal(isolated.size, 2);
              assert.equal(isolated.get("A/42"), "A");
              assert.equal(isolated.get("B/42"), "B");
              return ${JSON.stringify(verification)};
            }
          }
        }};
      }
    };`,
  );
  const baseUrl = "http://127.0.0.1:" + providerPort + "/v1";
  await fs.writeFile(
    path.join(project, "opencode.json"),
    JSON.stringify({
      plugin: [
        pathToFileURL(fixturePath).href,
        [
          pathToFileURL(packageRoot).href,
          {
            debounceMs: 20,
            cooldownMs: 0,
            reviewer: { type: "openai-compatible", baseUrl, model: "review" },
          },
        ],
      ],
      model: "fixture/primary",
      small_model: "fixture/primary",
      provider: {
        fixture: {
          npm: "@ai-sdk/openai-compatible",
          options: { baseURL: baseUrl, apiKey: "local" },
          models: { primary: { name: "primary", limit: { context: 128000, output: 4096 } } },
        },
      },
      share: "disabled",
      autoupdate: false,
      snapshot: false,
      permission: "allow",
    }),
  );
  child = spawn(binary, ["serve", "--hostname", "127.0.0.1", "--port", String(port), "--print-logs"], {
    cwd: project,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.on("error", (e) => {
    processError = e;
  });
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      hostLogs = (hostLogs + data).slice(-10000);
    });
  let health;
  await until(async () => {
    try {
      health = await request("/global/health");
      return health.healthy;
    } catch {
      return false;
    }
  }, "Host did not start");
  assert.match(health.version, /^1\./);
  async function prompt(text) {
    const session = await request("/session", "POST", { title: "v1 fixture" });
    const message = await request("/session/" + session.id + "/message", "POST", {
      model: { providerID: "fixture", modelID: "primary" },
      parts: [{ type: "text", text }],
    });
    if (mockError) throw mockError;
    assert.equal(message.info.error, undefined, JSON.stringify(message.info.error));
    assert.equal(message.info.finish, "stop");
  }
  await prompt("Diagnose the invoice cache contamination across tenants and independently verify the cause");
  const file = path.join(project, ".opencode", "skills", skillId, "SKILL.md");
  await until(
    async () => (await fs.readFile(file, "utf8").catch(() => "")).includes(marker),
    "Idle review did not publish the verified skill",
  );
  await prompt(title);
  assert.equal(reviewRequests, 1);
  assert.ok(contextDelivered && toolDelivered);
  console.log(
    JSON.stringify({
      passed: true,
      version: health.version,
      reviewRequests,
      skillPublished: skillId,
      contextDelivered,
      toolDelivered,
    }),
  );
} catch (error) {
  console.error(hostLogs.replaceAll(env.OPENCODE_SERVER_PASSWORD, "[redacted]"));
  throw error;
} finally {
  if (child?.pid && child.exitCode === null && child.signalCode === null) {
    const stopped = once(child, "exit");
    child.kill();
    await stopped;
  }
  mock.closeAllConnections();
  await new Promise((resolve) => mock.close(resolve));
  if (
    path.dirname(temp) === path.resolve(os.tmpdir()) &&
    path.basename(temp).startsWith("autoskill-v1-smoke-")
  )
    await fs.rm(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
