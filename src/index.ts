import v2 from "./adapters/opencode/index.js";
import type { Plugin as V1Plugin } from "@opencode-ai/plugin";

// The v1 loader calls server and the v2 loader calls setup. Keep the v1 SDK schema
// dependency off the v2 startup path.
const server: V1Plugin = async (input, options) => (await import("./adapters/opencode/v1.js")).setupV1Adapter(input, options);
export default { ...v2, server };
export * from "./adapters/opencode/index.js";
