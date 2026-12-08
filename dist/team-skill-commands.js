import * as path from "node:path";
import { SkillStore } from "./skills.js";
import { acquireFileLock } from "./lock.js";
import { ensurePrivateDirectory, ensurePrivateIgnore } from "./state.js";
import { realDirectoryTree } from "./sqlite.js";
import { readSafeFile, sha256, writeSafeFile } from "./portable/install.js";
import { resolveStorageLayout } from "./storage-layout.js";
import { assertPrivateApprovalPath, decodeTeamManifest, encodeTeamManifest, libraryPath, sameTeamRecord, TEAM_MANIFEST_BYTES, teamContentHash, teamTrustPaths } from "./team-skills.js";
async function recordFor(skill, skillsRoot) {
    if (skill.archived || skill.ownership === "unmanaged" || !skill.version || skill.compatibilityInvalid) {
        throw new Error(`Skill ${skill.id} has no eligible generated revision.`);
    }
    const body = await readSafeFile(skill.path, 256_000);
    if (body === undefined || sha256(body) !== skill.sha256)
        throw new Error(`Skill ${skill.id} changed; review it again.`);
    return { id: skill.id, path: libraryPath(skillsRoot, skill.path), version: skill.version, sha256: teamContentHash(body) };
}
export async function teamSkillCommand(root, command, id, dryRun = false) {
    const files = teamTrustPaths(root), layout = resolveStorageLayout(root);
    const file = command === "share" ? files.manifest : files.approvals;
    if (command !== "share")
        assertPrivateApprovalPath(root, file);
    const execute = async () => {
        const before = await readSafeFile(file, TEAM_MANIFEST_BYTES), entries = decodeTeamManifest(before);
        const selected = [], changed = [], unavailable = [];
        if (command === "untrust") {
            for (const entry of entries.values())
                if (!id || entry.id === id) {
                    selected.push(entry);
                    changed.push(entry.id);
                    entries.delete(entry.id);
                }
        }
        else {
            const store = new SkillStore(root);
            const listed = (await store.list({ readOnly: true })).filter(skill => !skill.archived);
            const byId = new Map();
            for (const skill of listed)
                byId.set(skill.id, byId.has(skill.id) ? null : skill);
            if (command === "share") {
                for (const [key, skill] of byId) {
                    if (id && key !== id)
                        continue;
                    if (!skill)
                        throw new Error(`Multiple skill paths have id ${key}; resolve the conflict before sharing.`);
                    if (skill.ownership === "managed")
                        selected.push(await recordFor(skill, layout.skillsRoot));
                }
            }
            else {
                const publishedText = await readSafeFile(files.manifest, TEAM_MANIFEST_BYTES);
                if (publishedText === undefined)
                    throw new Error("No .autoskill/team-skills.json found. The author can create it with skills share.");
                for (const record of decodeTeamManifest(publishedText).values()) {
                    if (id && record.id !== id)
                        continue;
                    const skill = byId.get(record.id);
                    if (!skill || skill.ownership === "unmanaged" || !skill.version || skill.compatibilityInvalid ||
                        !sameTeamRecord(await recordFor(skill, layout.skillsRoot), record)) {
                        unavailable.push(record.id);
                        continue;
                    }
                    selected.push(record);
                }
                if (await readSafeFile(files.manifest, TEAM_MANIFEST_BYTES) !== publishedText)
                    throw new Error("Team manifest changed; review it again.");
            }
            for (const record of selected) {
                if (!sameTeamRecord(entries.get(record.id), record))
                    changed.push(record.id);
                entries.set(record.id, record);
            }
        }
        if (id && !selected.length)
            throw new Error(`Skill ${id} is unavailable for ${command}; check its body, revision and manifest.`);
        if (changed.length && !dryRun) {
            const after = encodeTeamManifest(entries);
            decodeTeamManifest(after);
            await writeSafeFile(file, after, before === undefined ? null : sha256(before), TEAM_MANIFEST_BYTES);
        }
        return { action: command, dryRun, manifest: files.manifest, skillsRoot: layout.skillsRoot, selected, changed, unavailable };
    };
    if (dryRun)
        return execute();
    const lockFile = command === "share" ? path.join(layout.stateRoot, "team-share.lock") : file + ".lock";
    const release = await acquireFileLock(lockFile, async () => {
        if (command === "share") {
            await ensurePrivateDirectory(root);
            return;
        }
        const directory = path.dirname(file);
        await realDirectoryTree(path.parse(directory).root, directory);
        await ensurePrivateIgnore(directory);
    }, 5_000);
    if (!release)
        throw new Error("Another team skill operation is running; retry shortly.");
    try {
        return await execute();
    }
    finally {
        await release();
    }
}
//# sourceMappingURL=team-skill-commands.js.map