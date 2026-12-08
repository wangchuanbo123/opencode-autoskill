import { realpath } from "node:fs/promises";
import type { Hooks, PluginInput } from "@opencode-ai/plugin";
import { z } from "zod";
import { readOptions } from "../../config.js";
import { AutoSkillEngine } from "../../engine.js";
import { readPortableConfig } from "../../portable/install.js";
import { generateReview, reviewerStatus, type ReviewerConfig } from "../../portable/reviewer.js";
import { resolveStorageLayout } from "../../storage-layout.js";
import { digest, matchesSession } from "../../tasks.js";
import type { EnginePort, TaskSnapshot, ToolRecord } from "../../types.js";
import { abortable } from "../../operation-context.js";
import type { EngineFactory } from "./index.js";

type Session = NonNullable<Awaited<ReturnType<PluginInput["client"]["session"]["get"]>>["data"]>;
type Records = Parameters<NonNullable<Hooks["experimental.chat.messages.transform"]>>[1]["messages"];
type Parts = Records[number]["parts"];
type Boundary = NonNullable<TaskSnapshot["taskBoundaries"]>[number];

function visibleText(parts: Parts): string {
  return parts.flatMap(part => part.type === "text" && !part.ignored && !part.synthetic ? [part.text] : []).join("\n");
}

/** Attribute each assistant step to its user parent. An idle event alone proves no task outcome. */
export function normalizeV1Snapshot(session: Session, records: Records): TaskSnapshot {
  const turns = new Map<string, { messages: TaskSnapshot["messages"]; boundary: Boundary; agent: string }>();
  for (const { info, parts } of records) {
    if (info.sessionID !== session.id) continue;
    if (info.id === session.revert?.messageID) break;
    const text = visibleText(parts);
    if (info.role === "user") {
      if (!text.trim() || info.agent?.startsWith("autoskill")) continue;
      turns.set(info.id, { messages: [{ id: info.id, role: "user", text, tools: [], createdAt: info.time.created }],
        boundary: { messageId: info.id, terminal: "unknown", executionCompleted: false }, agent: info.agent });
      continue;
    }
    const turn = turns.get(info.parentID);
    if (!turn || info.summary) continue;
    const tools: ToolRecord[] = parts.flatMap(part => {
      if (part.type !== "tool") return [];
      const state = part.state;
      return [{ id: part.callID, name: part.tool, input: state.input,
        status: state.status === "completed" || state.status === "error" ? state.status : "pending",
        output: state.status === "completed" ? state.output : state.status === "error" ? state.error : "" }];
    });
    turn.messages.push({ id: info.id, role: "assistant", text, tools, createdAt: info.time.created,
      completedAt: info.time.completed, error: info.error?.name, finish: info.finish });
    turn.boundary.terminal = info.error?.name === "MessageAbortedError" ? "interrupted" : info.error ? "failure" : "unknown";
    turn.boundary.executionCompleted = !info.error && info.time.completed !== undefined && info.finish === "stop";
  }
  const ordered = [...turns.values()], last = ordered.at(-1);
  return { sessionId: session.id, parentId: session.parentID, directory: session.directory, agent: last?.agent,
    messages: ordered.flatMap(turn => turn.messages), taskBoundaries: ordered.map(turn => turn.boundary),
    terminal: last?.boundary.terminal ?? "unknown", executionCompleted: last?.boundary.executionCompleted ?? false };
}

/** OpenCode v1 invokes a server factory and dispatches returned hooks. */
export async function setupV1Adapter(input: PluginInput, options: Record<string, unknown> = {},
  createEngine: EngineFactory = port => new AutoSkillEngine(port)): Promise<Hooks> {
  const root = await realpath(input.directory);
  const portable = resolveStorageLayout(root).kind === "portable";
  const shared = portable ? await readPortableConfig(root) : undefined;
  const { reviewer: configured, ...localOptions } = options;
  const reviewer = (configured ?? shared?.reviewer) as ReviewerConfig | undefined;
  const backend = reviewerStatus(reviewer);
  const effective = { ...shared?.options, ...(shared ? { agentPolicy: shared.agentPolicy } : {}), ...localOptions,
    ...(reviewer ? { model: { providerID: "autoskill-reviewer", id: reviewer.model } } : {}),
    ...(shared?.adapters.opencode?.enabled === false ? { enabled: false } : {}) };
  const settings = readOptions(effective);
  const lifetime = new AbortController();
  const signalFor = (signal?: AbortSignal) => signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
  const session = input.client?.session;
  const reuseMissing = typeof session?.get === "function" ? [] : ["session.get"];
  const reviewMissing = [...reuseMissing, ...(typeof session?.messages === "function" ? [] : ["session.messages"]),
    ...(backend.reasonCode ? [backend.reasonCode] : [])];
  const canReview = reviewMissing.length === 0;
  const readSession = async (id: string, signal: AbortSignal) =>
    (await session.get({ path: { id }, query: { directory: root }, signal, throwOnError: true })).data;
  const scope = async (id: string, signal: AbortSignal) => {
    if (matchesSession(id, settings.excludeSessions)) return false;
    const info = await readSession(id, signal);
    return info.id === id && (!info.parentID || settings.agentPolicy === "independent") && await realpath(info.directory) === root;
  };
  const port: EnginePort = {
    root, compatibilityHostId: "opencode", ...(portable ? { hostId: "opencode", workspaceId: root } : {}),
    options: effective, backgroundWorker: canReview,
    capabilities: { hostVersion: "v1", supported: canReview, missing: reviewMissing },
    reuseCapabilities: { hostVersion: "v1", supported: !reuseMissing.length, missing: reuseMissing },
    hostCapabilities: ["opencode.v1.chat.message", ...["session.get", "session.messages"].filter(method => !reviewMissing.includes(method)).map(method => `opencode.v1.${method}`)],
    async snapshot(id, _terminal, signal) {
      const used = signalFor(signal);
      const [info, records] = await Promise.all([readSession(id, used),
        session.messages({ path: { id }, query: { directory: root }, signal: used, throwOnError: true })]);
      return { ...normalizeV1Snapshot(info, records.data), hostId: port.hostId, workspaceId: port.workspaceId };
    },
    generate: ({ prompt, signal }) => generateReview(reviewer, { prompt, signal: signalFor(signal) }),
    // The shared engine already lists the local SkillStore. v1 has no SDK operation to reload its native catalog.
    listSkills: async () => [], reloadSkills: async () => {},
    log(level, message) { console[level](`[opencode-autoskill] ${message}`); },
  };
  const engine = createEngine(port);
  const reuse = settings.enabled && settings.reuseEnabled && !reuseMissing.length && engine.prepareReuse && engine.reuseContext;
  const activeContexts = new Set<string>();
  const json = (value: unknown) => JSON.stringify(value, null, 2);
  const tools: NonNullable<Hooks["tool"]> = {
    autoskill_status: { description: "Show AutoSkill review and reuse status.", args: {},
      async execute(_args, ctx) { return json(await abortable(signalFor(ctx.abort), () => engine.status())); } },
    autoskill_review: { description: "Review completed tasks. A dry run creates a draft. Force bypasses only the complexity threshold.",
      args: { force: z.boolean().optional(), dryRun: z.boolean().optional() }, async execute(args, ctx) {
        if (!canReview) return json({ status: "unavailable", reasonCode: backend.reasonCode ?? "host_api_unavailable" });
        return json(await engine.review(ctx.sessionID, args.force === true, signalFor(ctx.abort), args.dryRun === true));
      } },
  };
  const scopedTool = async (ctx: { sessionID: string; agent: string; abort: AbortSignal }, work: (signal: AbortSignal) => Promise<unknown>) => {
    const signal = signalFor(ctx.abort);
    if (ctx.agent?.startsWith("autoskill") || !await scope(ctx.sessionID, signal)) return json({ status: "unavailable", reasonCode: "session_out_of_scope" });
    if (!activeContexts.has(ctx.sessionID)) return json({ status: "unavailable", reasonCode: "task_context_missing" });
    return json(await abortable(signal, () => work(signal)));
  };
  const skillId = z.string().min(1).max(128);
  if (reuse && engine.searchReuse) tools.autoskill_search = { description: "Search the project AutoSkill library for the current task.",
    args: { query: z.string().trim().min(1).max(1500) }, execute: (args, ctx) =>
      scopedTool(ctx, signal => engine.searchReuse!({ sessionId: ctx.sessionID, query: String(args.query), signal })) };
  if (reuse && engine.loadReuse) tools.autoskill_load = { description: "Load a shortlisted AutoSkill procedure after checking its applicability.",
    args: { skillId }, execute: (args, ctx) =>
      scopedTool(ctx, signal => engine.loadReuse!({ sessionId: ctx.sessionID, skillId: String(args.skillId), signal })) };
  if (reuse && engine.reuseFeedback) tools.autoskill_feedback = { description: "Report use and outcome of a loaded AutoSkill procedure.",
    args: { skillId, used: z.boolean(), outcome: z.enum(["success", "failure", "unknown"]) }, execute: (args, ctx) =>
      scopedTool(ctx, signal => engine.reuseFeedback!({ sessionId: ctx.sessionID, skillId: String(args.skillId), used: args.used === true,
        outcome: args.outcome === "success" || args.outcome === "failure" ? args.outcome : "unknown", signal })) };
  const runHook = async (id: string, agent: string, work: (signal: AbortSignal) => Promise<void>) => {
    if (!reuse || agent?.startsWith("autoskill") || lifetime.signal.aborted) return;
    const signal = signalFor(AbortSignal.timeout(settings.reuseTimeoutMs));
    try { await abortable(signal, async () => { if (await scope(id, signal)) await work(signal); }); }
    catch { if (!lifetime.signal.aborted) port.log("warn", "OpenCode v1 skill reuse was unavailable for this request."); }
  };
  let cleanup: Promise<void> | undefined;
  const dispose = () => {
    lifetime.abort();
    activeContexts.clear();
    return cleanup ??= engine.dispose();
  };
  const hooks: Hooks & { dispose(): Promise<void> } = {
    tool: tools,
    dispose,
    async event({ event }) {
      if (event.type === "session.deleted") activeContexts.delete(event.properties.info.id);
      if (event.type === "server.instance.disposed") {
        if (event.properties.directory === input.directory) await dispose();
        return;
      }
      if (!settings.enabled || !canReview || lifetime.signal.aborted) return;
      if (event.type === "session.idle") engine.schedule(event.properties.sessionID, "idle");
      if (event.type === "session.error" && event.properties.sessionID)
        engine.schedule(event.properties.sessionID, event.properties.error?.name === "MessageAbortedError" ? "interrupted" : "failure");
    },
    async "chat.message"({ sessionID }, { message, parts }) {
      const text = visibleText(parts);
      if (text.trim() && message.sessionID === sessionID) await runHook(sessionID, message.agent, signal =>
        engine.prepareReuse!({ sessionId: sessionID, messageId: message.id, text, signal }));
    },
    async "experimental.chat.messages.transform"(_input, { messages }) {
      // Replace only our own transient additions if the host reuses the transformed array.
      for (const row of messages) row.parts = row.parts.filter(part => !(part.type === "text" && part.synthetic && part.metadata?.autoskillReuse === true));
      const user = [...messages].reverse().find(row => row.info.role === "user");
      if (!user || user.info.role !== "user") return;
      const { id, sessionID, agent } = user.info;
      activeContexts.delete(sessionID);
      const text = visibleText(user.parts);
      if (!text.trim()) return;
      await runHook(sessionID, agent, async signal => {
        const context = await engine.reuseContext!(sessionID, signal, id, digest(text), text);
        signal.throwIfAborted();
        if (context) activeContexts.add(sessionID);
        if (context?.text.trim()) user.parts.push({ type: "text", synthetic: true, metadata: { autoskillReuse: true },
          id: `autoskill-${id}`, messageID: id, sessionID, text: context.text });
      });
    },
  };
  return hooks;
}
