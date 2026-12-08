import { type TeamSkillRecord } from "./team-skills.js";
type TeamCommand = "share" | "trust" | "untrust";
export declare function teamSkillCommand(root: string, command: TeamCommand, id?: string, dryRun?: boolean): Promise<{
    action: TeamCommand;
    dryRun: boolean;
    manifest: string;
    skillsRoot: string;
    selected: TeamSkillRecord[];
    changed: string[];
    unavailable: string[];
}>;
export {};
