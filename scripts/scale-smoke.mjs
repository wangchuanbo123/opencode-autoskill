// Cold CLI processes against an installed project with a full default-size library.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SkillStore } from "../dist/skills.js";
import { installHost } from "../dist/portable/install.js";
import { resolveStorageLayout } from "../dist/storage-layout.js";

const cli = fileURLToPath(new URL("../bin/autoskill.mjs", import.meta.url));
const corpus = JSON.parse(await fs.readFile(new URL("../evaluation/reuse.json", import.meta.url), "utf8"));
const relevant = corpus.skills.find(skill => skill.id === "migration-lock-retry");
const query = corpus.cases.find(item => item.id === "specific-migration-lock").task;
const count = 100;
const scratch = await fs.mkdtemp(path.join(os.tmpdir(), "autoskill-scale-"));

async function seedProject(project) {
  await fs.mkdir(project);
  await installHost({ root: project, host: "claude-code" });
  const layout = resolveStorageLayout(project);
  // Bring across the Markdown and provenance only. The first hook has to build its own index.
  for (let i = 0; i < count; i++) {
    const skill = i === 0 ? relevant : {
      id: `palette-${i}`, name: `Swatch luminance ${i}`, description: "Inspect palette swatch luminance.",
      whenToUse: ["Calibrate palette luminance"], prerequisites: [], steps: ["Render the swatch", "Measure luminance"],
    };
    const source = path.join(scratch, "author", String(i));
    await fs.mkdir(source, { recursive: true });
    const stored = await new SkillStore(source).save({
      action: "create", skill: { ...skill, pitfalls: [], verification: ["Run the independent regression."] },
    }, { sessionId: "fixture", fingerprint: `fixture-${i}`, messageIds: [], evidence: [], createdAt: new Date().toISOString() });
    const from = resolveStorageLayout(source);
    await fs.cp(path.dirname(stored.path), path.join(layout.skillsRoot, skill.id), { recursive: true });
    await fs.cp(path.join(from.stateRoot, "provenance", skill.id), path.join(layout.stateRoot, "provenance", skill.id), { recursive: true });
  }
}

try {
  process.env.AUTOSKILL_STATE_HOME = path.join(scratch, "state");
  const project = path.join(scratch, "project");
  await seedProject(project);
  const timings = [], failures = [];
  for (let i = 0; i < count; i++) {
    const match = i % 2 === 0;
    const input = { session_id: `session-${i}`, prompt_id: `prompt-${i}`, cwd: project,
      prompt: match ? query : "Translate this greeting into French." };
    const start = performance.now();
    const child = spawnSync(process.execPath, [cli, "hook", "--host", "claude-code", "--event", "UserPromptSubmit", "--project", project], {
      input: JSON.stringify(input), encoding: "utf8", windowsHide: true, timeout: 10_000, env: { ...process.env, AUTOSKILL_INTERNAL: "0" },
    });
    timings.push(Math.round(performance.now() - start));
    try {
      assert.equal(child.status, 0, child.error?.message ?? child.stderr);
      const context = JSON.parse(child.stdout).hookSpecificOutput?.additionalContext ?? "";
      assert.match(context, /contextToken: [a-f0-9-]{36}/);
      if (match) assert.ok(context.includes(relevant.steps[0]), "expected the migration procedure");
      else assert.ok(context.includes("No relevant AutoSkill candidate"), "expected an empty shortlist");
    } catch (error) {
      failures.push({ run: i + 1, match, message: error.message });
    }
  }
  const sorted = timings.toSorted((a, b) => a - b);
  const p95Ms = sorted[Math.ceil(count * 0.95) - 1];
  console.log(JSON.stringify({ skills: count, processes: count, firstMs: timings[0], p50Ms: sorted[Math.ceil(count / 2) - 1],
    p95Ms, maxMs: sorted.at(-1), correct: count - failures.length, failures }, null, 2));
  assert.equal(failures.length, 0, "Every prompt should receive its expected context.");
  assert.ok(p95Ms < 1500, `Cold-process P95 was ${p95Ms} ms (budget 1500 ms).`);
} finally {
  assert.equal(path.dirname(path.resolve(scratch)), path.resolve(os.tmpdir()));
  assert.ok(path.basename(scratch).startsWith("autoskill-scale-"));
  await fs.rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
