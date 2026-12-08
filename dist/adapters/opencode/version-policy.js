export const V2_VERSION_RANGE = ">=2.2.7 <2.5.0";
const testedVersions = {
    1: ["1.18.29", "1.19.6"],
    2: ["2.2.7", "2.3.2", "2.4.2"],
};
/** The v1 SDK does not expose a running patch version. Only the listed v1 releases are verified. */
export function openCodeVersionPolicy(major, version) {
    const releases = testedVersions[major];
    const release = version?.replace(/^v/, "");
    const tested = release !== undefined && releases.includes(release);
    const parts = release && /^(\d+)\.(\d+)\.(\d+)(?:\+[^\s]+)?$/.exec(release);
    const minor = parts ? Number(parts[2]) : 0;
    const compatible = major === 1 ? tested
        : !!parts && Number(parts[1]) === 2 && minor >= 2 && minor < 5 && (minor > 2 || Number(parts[3]) >= 7);
    return { range: major === 2 ? V2_VERSION_RANGE : releases.join(" | "), inRange: version ? compatible : null, tested, testedVersions: releases };
}
//# sourceMappingURL=version-policy.js.map