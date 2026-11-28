import { type PortableHost } from "./install.js";
export declare function doctorHost(input: {
    root: string;
    host: PortableHost;
    binary?: string;
    opencodeMajor?: "1" | "2";
}): Promise<Record<string, unknown>>;
