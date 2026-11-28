import type { Hooks, PluginInput } from "@opencode-ai/plugin";
import type { TaskSnapshot } from "../../types.js";
import type { EngineFactory } from "./index.js";
type Session = NonNullable<Awaited<ReturnType<PluginInput["client"]["session"]["get"]>>["data"]>;
type Records = Parameters<NonNullable<Hooks["experimental.chat.messages.transform"]>>[1]["messages"];
/** Attribute each assistant step to its user parent. An idle event alone proves no task outcome. */
export declare function normalizeV1Snapshot(session: Session, records: Records): TaskSnapshot;
/** OpenCode v1 invokes a server factory and dispatches returned hooks. */
export declare function setupV1Adapter(input: PluginInput, options?: Record<string, unknown>, createEngine?: EngineFactory): Promise<Hooks>;
export {};
