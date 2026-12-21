export type DriftChangeType = "added" | "modified" | "deleted";

export interface DriftChange {
  path: string;
  type: DriftChangeType;
  commit: string;
}

export interface DriftComparisonResult {
  status: "clean" | "drift";
  repository: string;
  pinnedCommit: string;
  upstreamCommit: string;
  changes: DriftChange[];
  refreshCommand: string;
}

export interface CompareSkillBundlesOptions {
  cloneDir: string;
  upstreamRef?: string;
  sourcePath?: string;
  scriptsDir?: string;
}

export interface SyncDriftIssueOptions {
  result: DriftComparisonResult;
  repo: string | undefined;
  token: string | undefined;
  fetchImpl?: typeof fetch;
}

export interface SyncDriftIssueResult {
  action: "none" | "created" | "updated";
  issueNumber: number | null;
}

export function compareSkillBundles(options: CompareSkillBundlesOptions): DriftComparisonResult;

export function formatDriftReport(result: DriftComparisonResult): string;

export function syncDriftIssue(options: SyncDriftIssueOptions): Promise<SyncDriftIssueResult>;
