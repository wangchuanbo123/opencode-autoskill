import * as path from "node:path";
import { privateStateHome } from "./jobs.js";
import { readSafeFile, sha256 } from "./portable/install.js";
export const TEAM_MANIFEST_BYTES = 4_000_000;
export function hasReuseTrust(skill) {
    return (skill.ownership === "managed" || skill.ownership === "team-readonly") &&
        /^[a-f0-9]{64}$/.test(skill.sha256 ?? "") && skill.sha256 === skill.generatedHash;
}
export function teamTrustPaths(root) {
    const project = path.resolve(root);
    const identity = process.platform === "win32" ? project.toLowerCase() : project;
    return { manifest: path.join(project, ".autoskill", "team-skills.json"),
        approvals: path.join(privateStateHome(), "team-trust", sha256(identity) + ".json") };
}
export function teamContentHash(body) { return sha256(body.replace(/\r\n/g, "\n")); }
/** Version 1 Markdown carried no revision. The canonical digest also works on a fresh CRLF checkout. */
export function teamSkillRevision(metadata, body) {
    const revision = metadata["autoskill-revision"];
    if (typeof revision === "string")
        return revision;
    if (revision === undefined && metadata.autoskill === true && metadata["autoskill-version"] === 1) {
        return `legacy-${teamContentHash(body).slice(0, 16)}`;
    }
}
export function libraryPath(directory, file) { return path.relative(directory, file).split(path.sep).join("/"); }
export function decodeTeamManifest(text) {
    const entries = new Map();
    if (text === undefined)
        return entries;
    const data = JSON.parse(text);
    if (data?.schemaVersion !== 1 || !Array.isArray(data.skills) || data.skills.length > 10_000)
        throw new Error("Invalid team skill manifest.");
    for (const entry of data.skills) {
        if (!entry || typeof entry.id !== "string" || entry.id.length > 64 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.id) ||
            typeof entry.path !== "string" || entry.path.length > 4096 || entry.path.split("/").some((part) => !part || part === "." || part === ".." || /[\\:\x00-\x1f]/.test(part)) ||
            !(entry.path.endsWith("/" + entry.id + "/SKILL.md") || entry.path === entry.id + "/SKILL.md" || entry.path === entry.id + ".md") ||
            typeof entry.version !== "string" || !/^[a-zA-Z0-9_.:-]{1,128}$/.test(entry.version) ||
            typeof entry.sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry.sha256) || entries.has(entry.id))
            throw new Error("Invalid or duplicate team skill entry.");
        entries.set(entry.id, { id: entry.id, path: entry.path, version: entry.version, sha256: entry.sha256 });
    }
    return entries;
}
export function encodeTeamManifest(entries) {
    const skills = [...entries.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const text = JSON.stringify({ schemaVersion: 1, skills }, null, 2) + "\n";
    if (Buffer.byteLength(text) > TEAM_MANIFEST_BYTES || skills.length > 10_000)
        throw new Error("Team skill manifest exceeds its size limit.");
    return text;
}
export function sameTeamRecord(a, b) {
    return !!a && a.id === b.id && a.path === b.path && a.version === b.version && a.sha256 === b.sha256;
}
export function assertPrivateApprovalPath(root, file) {
    const relative = path.relative(path.resolve(root), file);
    if (relative !== ".." && !relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
        throw new Error("Team approvals require AUTOSKILL_STATE_HOME outside the project.");
    }
}
/** Only the intersection is eligible. A missing or invalid manifest leaves locally owned skills usable. */
export async function readTeamTrust(root) {
    const files = teamTrustPaths(root);
    try {
        const shared = await readSafeFile(files.manifest, TEAM_MANIFEST_BYTES);
        if (shared === undefined)
            return new Map();
        assertPrivateApprovalPath(root, files.approvals);
        const approved = decodeTeamManifest(await readSafeFile(files.approvals, TEAM_MANIFEST_BYTES));
        if (!approved.size)
            return approved;
        const records = decodeTeamManifest(shared);
        return new Map([...records].filter(([id, record]) => sameTeamRecord(approved.get(id), record)));
    }
    catch {
        return new Map();
    }
}
export function teamRecordMatches(trust, directory, id, file, version, body) {
    const entry = trust.get(id);
    return !!entry && entry.version === version && entry.path === libraryPath(directory, file) && entry.sha256 === teamContentHash(body);
}
//# sourceMappingURL=team-skills.js.map