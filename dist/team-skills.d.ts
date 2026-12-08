import type { ExistingSkill } from "./types.js";
export interface TeamSkillRecord {
    id: string;
    /** Forward-slash path relative to the active skill library. */
    path: string;
    version: string;
    /** SHA-256 of the UTF-8 Markdown with Git checkout CRLF normalized to LF. */
    sha256: string;
}
export type TeamTrust = ReadonlyMap<string, TeamSkillRecord>;
export declare const TEAM_MANIFEST_BYTES = 4000000;
export declare function hasReuseTrust(skill: Pick<ExistingSkill, "ownership" | "sha256" | "generatedHash">): boolean;
export declare function teamTrustPaths(root: string): {
    manifest: string;
    approvals: string;
};
export declare function teamContentHash(body: string): string;
/** Version 1 Markdown carried no revision. The canonical digest also works on a fresh CRLF checkout. */
export declare function teamSkillRevision(metadata: Record<string, unknown>, body: string): string | undefined;
export declare function libraryPath(directory: string, file: string): string;
export declare function decodeTeamManifest(text: string | undefined): Map<string, TeamSkillRecord>;
export declare function encodeTeamManifest(entries: TeamTrust): string;
export declare function sameTeamRecord(a: TeamSkillRecord | undefined, b: TeamSkillRecord): boolean;
export declare function assertPrivateApprovalPath(root: string, file: string): void;
/** Only the intersection is eligible. A missing or invalid manifest leaves locally owned skills usable. */
export declare function readTeamTrust(root: string): Promise<TeamTrust>;
export declare function teamRecordMatches(trust: TeamTrust, directory: string, id: string, file: string, version: unknown, body: string): boolean;
