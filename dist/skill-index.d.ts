import { SkillStore, type StoredSkill } from "./skills.js";
import { type RetrievalSkill } from "./retrieval.js";
export type CatalogSkill = StoredSkill & RetrievalSkill;
export interface SkillIndexSnapshot {
    revision: string;
    catalog: CatalogSkill[];
}
/** The SQLite file is a disposable projection, never an authority for loading a body. */
export declare function readSkillIndex(store: SkillStore, sensitivePatterns: string[], signal?: AbortSignal, prior?: SkillIndexSnapshot): Promise<SkillIndexSnapshot>;
