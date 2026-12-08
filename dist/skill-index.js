import * as path from "node:path";
import { createHash } from "node:crypto";
import { mapSkillFiles } from "./skills.js";
import { routingMetadata } from "./retrieval.js";
import { beginImmediate, openSqlite } from "./sqlite.js";
import { ensurePrivateDirectory } from "./state.js";
import { resolveStorageLayout } from "./storage-layout.js";
import { readTeamTrust } from "./team-skills.js";
const hash = (value) => createHash("sha256").update(value).digest("hex");
/** The SQLite file is a disposable projection, never an authority for loading a body. */
export async function readSkillIndex(store, sensitivePatterns, signal, prior) {
    const [files, trust] = await Promise.all([store.discover({ index: true, signal }), readTeamTrust(store.root)]);
    const index = path.join(resolveStorageLayout(store.root).stateRoot, "skill-index.sqlite");
    const policy = hash(JSON.stringify([2, sensitivePatterns]));
    const revision = hash(JSON.stringify([policy, files, [...trust]]));
    if (prior?.revision === revision)
        return prior;
    const previous = new Map();
    const changed = [];
    let db;
    try {
        try {
            db = await openSqlite(index, () => ensurePrivateDirectory(store.root));
            db.exec("CREATE TABLE IF NOT EXISTS skill_index (path TEXT PRIMARY KEY, stamp TEXT NOT NULL, metadata TEXT NOT NULL)");
            for (const row of db.prepare("SELECT path, stamp, metadata FROM skill_index").all())
                previous.set(row.path, row);
        }
        catch {
            // Index contention or damage cannot prevent a live lookup.
            db?.close();
            db = undefined;
            previous.clear();
            signal?.throwIfAborted();
        }
        const results = await mapSkillFiles(files, async (file) => {
            const key = path.relative(store.root, file.path);
            const stamp = JSON.stringify([policy, file.stamp, trust.get(file.id) ?? null]);
            const old = previous.get(key);
            previous.delete(key);
            if (old?.stamp === stamp) {
                try {
                    const [checksum, payload] = JSON.parse(old.metadata);
                    const cached = JSON.parse(payload);
                    if (checksum === hash(payload) && cached.id === file.id && cached.routing && Array.isArray(cached.routing.exclusionReasons)) {
                        return { ...cached, path: file.path, archived: file.archived };
                    }
                }
                catch { /* Rebuild a damaged row from the authoritative files. */ }
            }
            const skill = await store.readFresh(file, trust);
            if (!skill)
                return;
            const metadata = routingMetadata(skill, sensitivePatterns);
            const payload = JSON.stringify({ ...metadata, path: undefined });
            changed.push({ path: key, stamp, metadata: JSON.stringify([hash(payload), payload]) });
            return metadata;
        }, signal);
        signal?.throwIfAborted();
        if (db && (changed.length || previous.size) && await beginImmediate(db, 0)) {
            try {
                const upsert = db.prepare("INSERT OR REPLACE INTO skill_index(path,stamp,metadata) VALUES (?,?,?)");
                for (const row of changed)
                    upsert.run(row.path, row.stamp, row.metadata);
                const remove = db.prepare("DELETE FROM skill_index WHERE path=? AND stamp=?");
                for (const row of previous.values())
                    remove.run(row.path, row.stamp);
                db.exec("COMMIT");
            }
            catch {
                db.exec("ROLLBACK");
            }
        }
        return { revision, catalog: results.filter((skill) => !!skill) };
    }
    finally {
        db?.close();
    }
}
//# sourceMappingURL=skill-index.js.map