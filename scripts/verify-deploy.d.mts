export interface SnapshotFailure {
  message: string;
  hint?: string;
}

export interface SnapshotInspectionResult {
  ok: boolean;
  passed: string[];
  failures: SnapshotFailure[];
}

export function inspectSecretsSnapshot(
  text: string,
  options?: { requireMasterKey?: boolean },
): SnapshotInspectionResult;

export function readRevisionFromState(statePath: string): string | number | null;
