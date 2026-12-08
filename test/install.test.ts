import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";
import { parse } from "jsonc-parser";
import { runCli } from "../bin/autoskill.mjs";
import { AutoSkillEngine } from "../dist/engine.js";
import type { EnginePort } from "../src/types.ts";

const silent = { out() {}, error() {} };

async function fixture(t: test.TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "autoskill-install-"));
  const oldStateHome = process.env.AUTOSKILL_STATE_HOME;
  const oldConfigHome = process.env.AUTOSKILL_CONFIG_HOME;
  process.env.AUTOSKILL_STATE_HOME = path.join(root, "private-state");
  process.env.AUTOSKILL_CONFIG_HOME = path.join(root, "global-config");
  t.after(async () => {
    if (oldStateHome === undefined) delete process.env.AUTOSKILL_STATE_HOME; else process.env.AUTOSKILL_STATE_HOME = oldStateHome;
    if (oldConfigHome === undefined) delete process.env.AUTOSKILL_CONFIG_HOME; else process.env.AUTOSKILL_CONFIG_HOME = oldConfigHome;
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()));
    assert.ok(path.basename(root).startsWith("autoskill-install-"));
    await fs.rm(root, { recursive: true, force: true });
  });
  const project = path.join(root, "project");
  const pkg = path.join(root, "package");
  await fs.mkdir(project);
  await fs.mkdir(path.join(pkg, "dist"), { recursive: true });
  await fs.writeFile(path.join(pkg, "dist", "index.js"), "export default {};\n");
  await fs.writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "opencode-autoskill", type: "module" }));
  return { root, project, pkg, privateState: process.env.AUTOSKILL_STATE_HOME, args: ["--project", project, "--package", pkg] };
}

test("install preserves comments and other plugins, is idempotent, and uninstall removes only AutoSkill", async t => {
  const { project, pkg, privateState, args } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  const original = `// team configuration\n{\n  "model": "example/model",\n  "plugins": [\n    // keep this plugin\n    { "package": "other-plugin", "options": { "custom": true } },\n  ],\n  // keep provider settings\n  "provider": { "private": { "options": { "apiKey": "must-not-print" } } }\n}\n`;
  await fs.writeFile(file, original);
  const output: string[] = [];
  const io = { out(value: string) { output.push(value); }, error() {} };
  assert.equal(await runCli(["install", ...args], io), 0);
  const installedText = await fs.readFile(file, "utf8");
  const installed = parse(installedText);
  assert.equal(installed.plugins.length, 2);
  assert.equal(installed.plugins[1].package, pkg.replaceAll("\\", "/"));
  assert.match(installedText, /\/\/ team configuration/);
  assert.match(installedText, /\/\/ keep this plugin/);
  assert.match(installedText, /\/\/ keep provider settings/);
  assert.equal(installed.provider.private.options.apiKey, "must-not-print");
  assert.ok(!output.join("\n").includes("must-not-print"));
  const backupGroups = await fs.readdir(path.join(privateState!, "config-backups"));
  const backupsDir = path.join(privateState!, "config-backups", backupGroups[0]!);
  const backups = await fs.readdir(backupsDir);
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(path.join(backupsDir, backups[0]!), "utf8"), original);
  await runCli(["install", ...args], silent);
  assert.equal(await fs.readFile(file, "utf8"), installedText);
  assert.equal((await fs.readdir(backupsDir)).length, 1);
  // Changes made after installation must survive uninstallation.
  await fs.writeFile(file, installedText.replace('"example/model"', '"example/new-model"'));
  await runCli(["uninstall", ...args], silent);
  const removedText = await fs.readFile(file, "utf8");
  const removed = parse(removedText);
  assert.equal(removed.model, "example/new-model");
  assert.deepEqual(removed.plugins, [{ package: "other-plugin", options: { custom: true } }]);
  assert.match(removedText, /\/\/ keep this plugin/);
});

test("global and explicit config cannot mix and never create either scope", async t => {
  const { project, root, args, privateState } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  await fs.writeFile(file, '{"model":"unchanged"}');
  await assert.rejects(runCli(["install", "--global", "--config", file], silent), /--global/);
  await assert.rejects(runCli(["install", ...args, "--global"], silent), /--global/);
  assert.equal(await fs.readFile(file, "utf8"), '{"model":"unchanged"}');
  assert.equal(await fs.readdir(root).then(entries => entries.includes("global-config")), false);
  await assert.rejects(fs.access(privateState!));
});

test("v1 install auto-detects singular plugin, preserves tuple options and uninstalls cleanly", async t => {
  const { args, project, pkg } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  const options = { minToolCalls: 12, enabled: false };
  const original = JSON.stringify({ plugin: ["keep", ["opencode-autoskill", options]], model: "unchanged" });
  await fs.writeFile(file, original);
  const read = async () => parse(await fs.readFile(file, "utf8"));
  await assert.rejects(runCli(["install", ...args, "--opencode-major", "2"], silent), /--opencode-major/);
  assert.equal(await fs.readFile(file, "utf8"), original);
  await runCli(["install", ...args], silent);
  const reference = pathToFileURL(pkg).href;
  assert.deepEqual(await read(), { plugin: ["keep", [reference, options]], model: "unchanged" });
  const once = await fs.readFile(file, "utf8");
  await runCli(["install", ...args], silent);
  assert.equal(await fs.readFile(file, "utf8"), once);
  await runCli(["enable", ...args], silent);
  assert.deepEqual((await read()).plugin[1], [reference, { ...options, enabled: true }]);
  await runCli(["uninstall", ...args], silent);
  assert.deepEqual(await read(), { plugin: ["keep"], model: "unchanged" });
});

test("portable OpenCode install forwards an explicit v1 major for an empty project", async t => {
  const { args, project, pkg } = await fixture(t);
  const { runPortableCli } = await import("../bin/portable-cli.mjs");
  const flags = ["--host", "opencode", "--opencode-major", "1", ...args];
  await runPortableCli(["install", ...flags], silent);
  const file = path.join(project, "opencode.jsonc");
  const read = async () => parse(await fs.readFile(file, "utf8"));
  const schema = "https://opencode.ai/config.json";
  assert.deepEqual(await read(), { $schema: schema, plugin: [[pathToFileURL(pkg).href, { enabled: true }]] });
  await runPortableCli(["uninstall", ...flags], silent);
  assert.deepEqual(await read(), { $schema: schema, plugin: [] });
});

test("migration recognizes package identity, preserves options, and consolidates duplicates", async t => {
  const { project, root, pkg, args } = await fixture(t);
  const previous = path.join(root, "old-location");
  await fs.mkdir(previous);
  await fs.writeFile(path.join(previous, "package.json"), JSON.stringify({ name: "opencode-autoskill" }));
  const config = path.join(project, "opencode.jsonc");
  await fs.writeFile(config, JSON.stringify({ plugins: [
    { package: previous, options: { enabled: false, minToolCalls: 12 } },
    "unrelated-plugin", "opencode-autoskill@0.1.0",
  ] }));
  const output: string[] = [];
  const io = { out(value: string) { output.push(value); }, error() {} };
  await runCli(["status", ...args], io);
  assert.equal(JSON.parse(output.pop()!).matchingEntries, 2);
  await runCli(["install", ...args], io);
  assert.equal(JSON.parse(output.pop()!).action, "migrated");
  const installed = parse(await fs.readFile(config, "utf8"));
  assert.equal(installed.plugins.length, 2);
  assert.equal(installed.plugins[0].package, pkg.replaceAll("\\", "/"));
  assert.deepEqual(installed.plugins[0].options, { enabled: false, minToolCalls: 12 });
  assert.equal(installed.plugins[1], "unrelated-plugin");
});

test("uninstall preserves valid compact arrays and trailing commas at each position", async t => {
  const { project, args } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  for (const text of [
    '{"plugins":["opencode-autoskill@0.1.0",]}',
    '{"plugins":["other","opencode-autoskill@0.1.0",]}',
    '{"plugins":["opencode-autoskill@0.1.0","other"]}',
    '{"plugins":["first","opencode-autoskill@0.1.0","last"]}',
  ]) {
    await fs.writeFile(file, text);
    await runCli(["uninstall", ...args], silent);
    const errors: unknown[] = [];
    const value = parse(await fs.readFile(file, "utf8"), errors, { allowTrailingComma: true });
    assert.equal(errors.length, 0);
    assert.equal(value.plugins.some((entry: string) => entry.includes("autoskill")), false);
  }
});

test("installation manifest recognizes a previously installed directory after it disappears", async t => {
  const { project, root, pkg, args } = await fixture(t);
  await runCli(["install", ...args], silent);
  const moved = path.join(root, "moved-plugin");
  await fs.rename(pkg, moved);
  const movedArgs = ["--project", project, "--package", moved];
  const output: string[] = [];
  await runCli(["status", ...movedArgs], { out(value: string) { output.push(value); }, error() {} });
  assert.equal(JSON.parse(output.pop()!).installed, true);
  await runCli(["install", ...movedArgs], silent);
  const installed = parse(await fs.readFile(path.join(project, "opencode.jsonc"), "utf8"));
  assert.equal(installed.plugins.length, 1);
  assert.equal(installed.plugins[0].package, moved.replaceAll("\\", "/"));
  await runCli(["uninstall", ...movedArgs], silent);
  assert.deepEqual(parse(await fs.readFile(path.join(project, "opencode.jsonc"), "utf8")).plugins, []);
});

test("explicit replacement migrates an unrecorded missing local reference", async t => {
  const { project, root, pkg, args } = await fixture(t);
  const missing = path.join(root, "deleted-v01-package");
  const file = path.join(project, "opencode.jsonc");
  await fs.writeFile(file, JSON.stringify({ plugins: [{ package: missing, options: { minToolCalls: 12 } }, "other-plugin"] }));
  await runCli(["install", ...args, "--replace", missing], silent);
  const config = parse(await fs.readFile(file, "utf8"));
  assert.equal(config.plugins.length, 2);
  assert.equal(config.plugins[0].package, pkg.replaceAll("\\", "/"));
  assert.equal(config.plugins[0].options.minToolCalls, 12);
  assert.equal(config.plugins[1], "other-plugin");
});

test("private state cannot ignore an entire project and config cannot select another project", async t => {
  const { project, root, args } = await fixture(t);
  const config = path.join(project, "opencode.jsonc");
  await fs.writeFile(config, "{}");
  process.env.AUTOSKILL_STATE_HOME = root;
  await assert.rejects(runCli(["install", ...args], silent), /AUTOSKILL_STATE_HOME/);
  assert.equal(await fs.readFile(config, "utf8"), "{}");
  await fs.unlink(config);
  await assert.rejects(runCli(["install", ...args], silent), /AUTOSKILL_STATE_HOME/);
  await assert.rejects(fs.access(config));
  await assert.rejects(fs.access(path.join(root, ".gitignore")));
  await assert.rejects(runCli(["install", ...args, "--config", path.join(root, "opencode.jsonc")], silent), /同一项目目录/);
});

test("dry-run previews without touching configuration or private state", async t => {
  const { project, args, privateState } = await fixture(t);
  const output: string[] = [];
  await runCli(["install", ...args, "--dry-run"], { out(value: string) { output.push(value); }, error() {} });
  assert.equal(JSON.parse(output.pop()!).dryRun, true);
  await assert.rejects(fs.access(path.join(project, "opencode.jsonc")));
  await assert.rejects(fs.access(privateState!));
});

test("enable and disable preserve options; private configuration backups retain ten versions", async t => {
  const { project, args, privateState } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  await fs.writeFile(file, '{"provider":{"key":"fake-private-value"}}');
  await runCli(["install", ...args], silent);
  for (let index = 0; index < 14; index++) await runCli([index % 2 ? "enable" : "disable", ...args], silent);
  const groups = await fs.readdir(path.join(privateState!, "config-backups"));
  assert.equal((await fs.readdir(path.join(privateState!, "config-backups", groups[0]!))).length, 10);
  assert.equal(await fs.readFile(path.join(privateState!, ".gitignore"), "utf8"), "*\n");
  await assert.rejects(fs.access(path.join(project, ".opencode", "autoskill", "config-backups")));
  assert.equal(parse(await fs.readFile(file, "utf8")).provider.key, "fake-private-value");
});

test("runtime status explains non-started projects without creating queue files", async t => {
  const { project, args } = await fixture(t);
  const output: string[] = [];
  await runCli(["status", ...args, "--runtime"], { out(value: string) { output.push(value); }, error() {} });
  assert.equal(JSON.parse(output.pop()!).runtime.status, "not-started");
  await assert.rejects(fs.access(path.join(project, ".opencode")));
});

test("doctor distinguishes unavailable CLI from a supported host and never prints unrelated credentials", async t => {
  const { project, args } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  await fs.writeFile(file, '{"provider":{"apiKey":"fake-secret-never-print"},"plugins":[]}');
  const output: string[] = [];
  assert.equal(await runCli(["doctor", ...args, "--opencode", path.join(project, "missing-opencode")], { out(value: string) { output.push(value); }, error() {} }), 1);
  const result = JSON.parse(output.pop()!);
  assert.equal(result.opencodeVersion, "unavailable");
  assert.equal(result.supported, false);
  assert.equal(result.hostActivation, "not-observed");
  assert.doesNotMatch(JSON.stringify(result), /fake-secret-never-print/);
});

test("doctor accepts untested compatible patches, reports missing current interfaces, and shares results with --host opencode", async t => {
  const { project, root } = await fixture(t);
  await fs.writeFile(path.join(project, "opencode.json"), JSON.stringify({ plugins: [{ package: "opencode-autoskill" }] }));
  const windows = process.platform === "win32";
  const binary = path.join(root, windows ? "opencode.cmd" : "opencode");
  const setVersion = (version: string) => fs.writeFile(binary, windows ? `@echo off\r\necho ${version}\r\n` : `#!/bin/sh\necho ${version}\n`, { mode: 0o700 });
  async function doctor(...extra: string[]) {
    let output = "";
    const code = await runCli(["doctor", "--project", project, "--opencode", binary, ...extra],
      { out(value: string) { output = value; }, error(value: string) { assert.fail(value); } });
    return { code, result: JSON.parse(output) };
  }
  for (const [version, tested] of [["2.2.7", true], ["2.2.8", false]] as const) {
    await setVersion(version);
    const { code, result } = await doctor();
    assert.equal(code, 0);
    assert.equal(result.configurationReady, true);
    assert.equal(result.versionPolicy.inRange, true);
    assert.equal(result.versionPolicy.tested, tested);
    assert.equal(result.testedVersion, tested ? version : null);
    assert.equal(result.diagnosis, "awaiting-host");
    assert.match(result.nextAction, /启动 OpenCode/);
  }
  // Two engines in one project: a later portable observation must not erase the native observation.
  const valid = { hostVersion: "2.2.8", supported: true, missing: [] };
  const port: EnginePort = { root: project, compatibilityHostId: "opencode", capabilities: valid,
    reuseCapabilities: { ...valid, supported: false, missing: ["session.hook"] }, backgroundWorker: false,
    snapshot: async () => { throw new Error("no task"); }, generate: async () => "", listSkills: async () => [], reloadSkills: async () => {}, log() {} };
  const native = new AutoSkillEngine(port);
  await native.dispose();
  const portableCapabilities = { ...valid, hostVersion: "portable-events-v1" };
  const portable = new AutoSkillEngine({ ...port, compatibilityHostId: undefined, hostId: "codex", capabilities: portableCapabilities, reuseCapabilities: portableCapabilities });
  await portable.dispose();
  for (const flags of [[], ["--host", "opencode"]]) {
    const { code, result } = await doctor(...flags);
    assert.equal(code, 1);
    assert.equal(result.configurationReady, true);
    assert.equal(result.hostActivation, "observed");
    assert.equal(result.diagnosis, "missing-capabilities");
    assert.match(result.nextAction, /session\.hook/);
  }
  // A different CLI release needs fresh runtime evidence.
  await setVersion("2.3.0");
  assert.equal((await doctor()).result.diagnosis, "awaiting-host");
  await setVersion("2.5.0");
  for (const flags of [[], ["--host", "opencode"]]) {
    const { code, result } = await doctor(...flags);
    assert.equal(code, 1);
    assert.equal(result.configurationReady, true);
    assert.equal(result.versionPolicy.inRange, false);
    assert.equal(result.hostActivation, "not-observed");
    assert.equal(result.diagnosis, "unsupported-version");
  }
});

test("native installer infers v1 from a CLI shim and doctor probes the server entry and configured reviewer", async t => {
  const { project, pkg, root, args } = await fixture(t);
  const win = process.platform === "win32";
  const binary = path.join(root, win ? "host probe.cmd" : "host probe");
  await fs.writeFile(binary, win
    ? "@echo off\r\nif not \"%1\"==\"--version\" exit /b 1\r\necho private-probe-marker\r\necho opencode v1.18.29\r\n"
    : "#!/bin/sh\n[ \"$1\" = --version ] || exit 1\nprintf 'private-probe-marker\\nopencode v1.18.29\\n'\n", { mode: 0o700 });
  const flags = [...args, "--opencode", binary];
  assert.equal(await runCli(["install", ...flags], silent), 0);
  const file = path.join(project, "opencode.jsonc");
  const config = parse(await fs.readFile(file, "utf8"));
  assert.deepEqual(config.plugin, [[pathToFileURL(pkg).href, { enabled: true }]]);
  assert.equal(config.plugins, undefined);
  const key = "AUTOSKILL_TEST_V1_DOCTOR_KEY", saved = process.env[key];
  process.env[key] = "private-reviewer-marker";
  t.after(() => {
    if (saved === undefined) delete process.env[key];
    else process.env[key] = saved;
  });
  config.plugin[0][1].reviewer = { type: "openai-compatible", model: "fixture", baseUrl: "https://example.invalid/v1", apiKeyEnv: key };
  await fs.writeFile(file, JSON.stringify(config));
  const entry = path.join(pkg, "dist", "index.js");
  await fs.writeFile(entry, 'export default { id: "opencode-autoskill", server() {} };\n');
  const output: string[] = [];
  const io = { out(line: string) { output.push(line); }, error(line: string) { output.push(line); } };
  for (const selection of [[], ["--opencode-major", "1"]]) {
    assert.equal(await runCli(["doctor", ...flags, ...selection], io), 0);
    const result = JSON.parse(output.at(-1)!);
    assert.equal(result.opencodeMajor, 1);
    assert.equal(result.opencodeVersion, "1.18.29");
    assert.equal(result.supported, true);
    assert.equal(result.configurationReady, true);
    assert.deepEqual(result.reviewer, { available: true });
    assert.equal(result.hostActivation, "not-observed");
  }
  delete process.env[key];
  await runCli(["doctor", ...flags], io);
  assert.deepEqual(JSON.parse(output.at(-1)!).reviewer, { available: false, reasonCode: "model_credential_missing" });
  await fs.writeFile(entry, 'export default { id: "opencode-autoskill", setup() {} };\n');
  assert.equal(await runCli(["doctor", ...flags], io), 1);
  assert.deepEqual(JSON.parse(output.at(-1)!).module, { loaded: true, validDefinition: false });
  assert.doesNotMatch(output.join("\n"), /private-reviewer-marker|private-probe-marker/);
});

test("both configuration names require explicit selection", async t => {
  const { project, args } = await fixture(t);
  const json = path.join(project, "opencode.json");
  const jsonc = path.join(project, "opencode.jsonc");
  await fs.writeFile(json, "{}");
  await fs.writeFile(jsonc, "// selected\n{}");
  await assert.rejects(runCli(["install", ...args], silent), /--config/);
  assert.equal(await fs.readFile(json, "utf8"), "{}");
  await runCli(["install", ...args, "--config", jsonc], silent);
  assert.equal(await fs.readFile(json, "utf8"), "{}");
  assert.equal(parse(await fs.readFile(jsonc, "utf8")).plugins.length, 1);
});

test("doctor reports unknown options and masks configured sensitive fragments", async t => {
  const { project, args } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  const output: string[] = [];
  const io = { out(value: string) { output.push(value); }, error() {} };
  await fs.writeFile(file, JSON.stringify({ plugins: [{ package: "opencode-autoskill", options: { enabled: true, misspelledBudget: 20 } }] }));
  await runCli(["doctor", ...args, "--opencode", path.join(project, "missing-opencode")], io);
  assert.match(JSON.parse(output.pop()!).optionsError, /Unknown.*misspelledBudget/);
  await fs.writeFile(file, JSON.stringify({ plugins: [{ package: "opencode-autoskill", options: { sensitivePatterns: ["private-custom-fragment"] } }] }));
  await runCli(["doctor", ...args, "--opencode", path.join(project, "missing-opencode")], io);
  const result = JSON.parse(output.pop()!);
  assert.equal(result.optionsError, undefined);
  assert.deepEqual(result.effectiveOptions.sensitivePatterns, ["[configured fragment]"]);
  assert.doesNotMatch(JSON.stringify(result), /private-custom-fragment/);
});

test("invalid configuration and missing build fail without editing", async t => {
  const { project, pkg, args } = await fixture(t);
  const file = path.join(project, "opencode.jsonc");
  await fs.writeFile(file, '{ "plugins": "wrong" }');
  await assert.rejects(runCli(["install", ...args], silent), /plugins/);
  assert.equal(await fs.readFile(file, "utf8"), '{ "plugins": "wrong" }');
  await fs.writeFile(file, "{}");
  await fs.unlink(path.join(pkg, "dist", "index.js"));
  await assert.rejects(runCli(["install", ...args], silent), /npm run build/);
  assert.equal(await fs.readFile(file, "utf8"), "{}");
});

test("status shows installation state without revealing unrelated configuration", async t => {
  const { project, args } = await fixture(t);
  const output: string[] = [];
  const io = { out(value: string) { output.push(value); }, error() {} };
  await runCli(["status", ...args], io);
  assert.equal(JSON.parse(output.pop()!).installed, false);
  await runCli(["install", ...args], silent);
  await runCli(["status", ...args], io);
  const status = JSON.parse(output.pop()!);
  assert.equal(status.installed, true);
  assert.equal(status.enabled, true);
  const file = path.join(project, "opencode.jsonc");
  await fs.writeFile(file, (await fs.readFile(file, "utf8")).replace('"enabled": true', '"enabled": false'));
  await runCli(["status", ...args], io);
  assert.equal(JSON.parse(output.pop()!).enabled, false);
});

test("uninstall missing plugin does not create a configuration", async t => {
  const { project, args } = await fixture(t);
  await runCli(["uninstall", ...args], silent);
  await assert.rejects(fs.access(path.join(project, "opencode.jsonc")));
});
