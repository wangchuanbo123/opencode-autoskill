import type { Plugin as V1Plugin } from "@opencode-ai/plugin";
declare const _default: {
    server: V1Plugin;
    id: string;
    setup: typeof import("./adapters/opencode/index.js").setupAdapter;
};
export default _default;
export * from "./adapters/opencode/index.js";
