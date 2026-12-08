export declare const V2_VERSION_RANGE = ">=2.2.7 <2.5.0";
/** The v1 SDK does not expose a running patch version. Only the listed v1 releases are verified. */
export declare function openCodeVersionPolicy(major: 1 | 2, version?: string): {
    range: string;
    inRange: boolean | null;
    tested: boolean;
    testedVersions: readonly string[];
};
