import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { runCli } from "../bin/autoskill.mjs";
import { SkillStore } from "../dist/skills.js";
import { ReuseEngine } from "../dist/reuse.js";
import { readOptions } from "../dist/config.js";
import { syncNativeSkills } from "../dist/portable/sync.js";
import { teamTrustPaths } from "../dist/team-skills.js";
import type { ReviewDecision } from "../src/types.ts";

const query = "Recover concurrent database migration lock with bounded retry";
const sample = JSON.parse(await fs.readFile(new URL("../evaluation/reuse.json", import.meta.url), "utf8")).skills;
function decision(i: number): ReviewDecision {
  return { action: "create", reason: "Fixture", taskCompleted: true, reusable: true, confidence: 0.99, evidence: [],
    skill: { ...sample[i], pitfalls: [], verification: ["Run the independent targeted regression."] } };
}
const source = { sessionId: "private-session", fingerprint: "private-evidence", messageIds: [], evidence: [], createdAt: new Date().toISOString() };

function git(root: string, ...args: string[]): string {
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(root, ".empty-git-config"), GIT_ATTR_NOSYSTEM: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE"]) delete (env as NodeJS.ProcessEnv)[key];
  return execFileSync("git", ["-c", "commit.gpgSign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args],
    { cwd: root, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
async function cli(root: string, ...args: string[]) {
  let output = "";
  const code = await runCli(["skills", ...args, "--project", root], { out: (line: string) => { output = line; }, error() {} });
  assert.equal(code, 0);
  return JSON.parse(output);
}
async function fixture(t: test.TestContext) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "autoskill-team-"));
  const author = path.join(dir, "author"), reader = path.join(dir, "reader");
  const oldHome = process.env.AUTOSKILL_STATE_HOME;
  process.env.AUTOSKILL_STATE_HOME = path.join(dir, "user-state");
  t.after(async () => {
    if (oldHome === undefined) delete process.env.AUTOSKILL_STATE_HOME; else process.env.AUTOSKILL_STATE_HOME = oldHome;
    assert.equal(path.dirname(dir), path.resolve(os.tmpdir())); assert.ok(path.basename(dir).startsWith("autoskill-team-"));
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  await fs.mkdir(author);
  git(author, "init", "--quiet"); git(author, "config", "core.autocrlf", "false");
  const store = new SkillStore(author);
  for (const i of [0, 1]) await store.save(decision(i), source);
  const preview = await cli(author, "share", "--dry-run");
  assert.equal(preview.changed.length, 2); await assert.rejects(fs.access(preview.manifest), { code: "ENOENT" });
  const shared = await cli(author, "share");
  const publicText = await fs.readFile(shared.manifest, "utf8");
  assert.doesNotMatch(publicText, /private-session|private-evidence/);
  for (const item of JSON.parse(publicText).skills) assert.deepEqual(Object.keys(item).sort(), ["id", "path", "sha256", "version"]);
  git(author, "add", "."); git(author, "commit", "--quiet", "-m", "Share generated skills");
  git(dir, "clone", "--quiet", "--config", "core.autocrlf=true", author, reader);
  return { author, reader, store, dir, shared };
}

test("a Git checkout can approve read-only reuse across line endings without gaining edit rights", async t => {
  const { reader } = await fixture(t), store = new SkillStore(reader), id = sample[0].id;
  const original = await store.inspect(id);
  assert.equal(original.skill.ownership, "user-modified"); assert.match(original.skill.content!, /\r\n/);
  const runtime = new ReuseEngine(reader, readOptions(), { root: reader, listSkills: async () => [], reloadSkills: async () => {}, log() {},
    snapshot: async () => { throw new Error("unused"); }, generate: async () => { throw new Error("unused"); } });
  try {
    const route = async (messageId: string) => {
      await runtime.prepare({ sessionId: "task", messageId, text: query });
      return runtime.context("task", undefined, messageId);
    };
    assert.deepEqual((await route("before"))?.candidateIds ?? [], []);
    const preview = await cli(reader, "trust", "--dry-run"); assert.equal(preview.changed.length, 2);
    await assert.rejects(fs.access(teamTrustPaths(reader).approvals), { code: "ENOENT" });
    await cli(reader, "trust");
    const used = await route("after");
    assert.ok(used?.candidateIds.includes(id)); assert.match(used!.text, /Diagnose the migration lock owner/);
    const approved = await store.inspect(id);
    assert.equal(approved.skill.ownership, "team-readonly"); assert.equal(approved.skill.managed, false);
    assert.equal(approved.skill.sha256, original.skill.sha256); assert.equal(approved.provenance, undefined);
    assert.equal(git(reader, "status", "--porcelain"), "");
    await assert.rejects(store.archive(id), /unchanged generated/);
    await assert.rejects(store.restore(id), /not managed/);
    await assert.rejects(store.save({ ...decision(0), action: "update" }, source, { expectedPreviousHash: approved.skill.sha256 }), /untrusted provenance/);
    await syncNativeSkills({ root: reader, host: "codex" });
    const exported = path.join(reader, ".agents", "skills", id, "SKILL.md");
    assert.equal(await fs.readFile(exported, "utf8"), approved.skill.content);
    await runtime.prepare({ sessionId: "task", messageId: "prepared-before-revocation", text: query });
    await cli(reader, "untrust", id); await syncNativeSkills({ root: reader, host: "codex" });
    await assert.rejects(fs.access(exported), { code: "ENOENT" });
    const pending = await runtime.context("task", undefined, "prepared-before-revocation");
    assert.ok(!pending?.candidateIds.includes(id)); assert.doesNotMatch(pending?.text ?? "", /Diagnose the migration lock owner/);
    assert.deepEqual((await route("revoked"))?.candidateIds ?? [], []);
    assert.equal((await store.inspect(sample[1].id)).skill.ownership, "team-readonly");
  } finally { await runtime.close(); }
});

test("version 1 generated Markdown keeps its bytes and shares a stable revision across Git line endings", async t => {
  const { author, reader } = await fixture(t), id = "legacy-palette";
  const relative = `.opencode/skills/${id}/SKILL.md`, file = path.join(author, relative);
  // v0.1 kept the version-1 header in Markdown and its provenance in a sibling SOURCE.json.
  const body = ["---", `name: ${id}`, "description: Calibrate palette swatch luminance.", "metadata:",
    "  autoskill: true", "  autoskill-version: 1", "---", "", "# Palette calibration", "", "## Procedure",
    "1. Measure the swatch luminance.", "", "## Verification", "- Compare the reference swatch.", ""].join("\n");
  const digest = createHash("sha256").update(body).digest("hex"), version = `legacy-${digest.slice(0, 16)}`;
  const directory = path.dirname(file); await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(file, body);
  await fs.writeFile(path.join(directory, "SOURCE.json"), JSON.stringify({ ...source, skillId: id, skillSha256: digest }));
  assert.equal((await cli(author, "share", id, "--dry-run")).selected[0].version, version);
  await new SkillStore(author).list(); // Exercise the existing sidecar migration before publishing.
  const shared = await cli(author, "share", id);
  assert.equal(shared.selected[0].version, version);
  assert.equal(await fs.readFile(file, "utf8"), body);
  git(author, "add", relative, ".autoskill/team-skills.json");
  git(author, "commit", "--quiet", "-m", "Share a legacy palette revision");
  git(reader, "pull", "--quiet", "--ff-only");
  const checkout = await fs.readFile(path.join(reader, relative), "utf8");
  assert.match(checkout, /\r\n/);
  assert.deepEqual((await cli(reader, "trust", id)).changed, [id]);
  const local = await new SkillStore(reader).inspect(id);
  assert.equal(local.skill.ownership, "team-readonly");
  assert.equal(local.skill.version, version); assert.equal(local.provenance, undefined);
  assert.equal(git(reader, "status", "--porcelain"), "");
  const exported = await syncNativeSkills({ root: reader, host: "codex" });
  assert.ok((exported.exported as string[]).includes(id));
  assert.equal(await fs.readFile(path.join(reader, ".agents", "skills", id, "SKILL.md"), "utf8"), checkout);
});

test("changing one shared revision requires another approval for just that skill", async t => {
  const { author, reader, store, dir } = await fixture(t), id = sample[0].id;
  await cli(reader, "trust");
  const other = path.join(dir, "second-reader"); git(dir, "clone", "--quiet", author, other);
  assert.equal((await new SkillStore(other).inspect(id)).skill.ownership, "user-modified");
  const revised = decision(0); revised.action = "update"; revised.skill!.steps.push("Confirm the release deadline.");
  await store.save(revised, source, { expectedPreviousHash: (await store.inspect(id)).skill.sha256 });
  await cli(author, "share", id); git(author, "add", "."); git(author, "commit", "--quiet", "-m", "Update one skill"); git(reader, "pull", "--quiet", "--ff-only");
  const local = new SkillStore(reader);
  assert.equal((await local.inspect(id)).skill.ownership, "user-modified");
  assert.equal((await local.inspect(sample[1].id)).skill.ownership, "team-readonly");
  assert.deepEqual((await cli(reader, "trust", "--dry-run")).changed, [id]);
  assert.deepEqual((await cli(reader, "trust", id)).changed, [id]);
  const item = (await local.inspect(id)).skill;
  assert.equal(item.ownership, "team-readonly");
  await fs.appendFile(item.path, "\nA local edit.\n");
  assert.equal((await local.inspect(id)).skill.ownership, "user-modified");
  assert.deepEqual((await cli(reader, "trust", "--dry-run")).unavailable, [id]);
  await assert.rejects(cli(reader, "trust", id), /unavailable/);
});

test("approved flat Markdown exports to other hosts and revokes without duplicating the source library", async t => {
  const { author, reader, store } = await fixture(t), id = sample[0].id;
  const original = (await store.inspect(id)).skill.path;
  const flat = path.join(path.dirname(path.dirname(original)), id + ".md");
  await fs.rename(original, flat);
  await cli(author, "share", id); git(author, "add", "."); git(author, "commit", "--quiet", "-m", "Share the flat skill");
  git(reader, "pull", "--quiet", "--ff-only"); await cli(reader, "trust", id);
  const local = (await new SkillStore(reader).inspect(id)).skill;
  assert.equal(path.basename(local.path), id + ".md"); assert.equal(local.ownership, "team-readonly");
  const nativeFile = path.join(reader, ".agents", "skills", id, "SKILL.md");
  const preview = await syncNativeSkills({ root: reader, host: "codex", dryRun: true });
  assert.deepEqual(preview.exported, [id]);
  await assert.rejects(fs.access(nativeFile), { code: "ENOENT" }); assert.equal(git(reader, "status", "--porcelain"), "");
  assert.deepEqual((await syncNativeSkills({ root: reader, host: "opencode" })).exported, []);
  await assert.rejects(fs.access(path.join(path.dirname(local.path), id, "SKILL.md")), { code: "ENOENT" });
  await syncNativeSkills({ root: reader, host: "codex" }); assert.equal(await fs.readFile(nativeFile, "utf8"), local.content);
  await cli(reader, "untrust", id);
  assert.deepEqual((await syncNativeSkills({ root: reader, host: "codex" })).revoked, [id]);
  await assert.rejects(fs.access(nativeFile), { code: "ENOENT" });
  assert.equal(await fs.readFile(local.path, "utf8"), local.content);
});
