import { normalizeDiffLineCount } from './lineCount';
import { createTrackedSessionFile, emptySessionDiffStats, parseSessionBestEffortFileDiffsFromFile, parseSessionDiffStatsFromFile, SessionDiffTracker, summarizeSessionFileDiffs } from './sessionDiffTracker';
import type {
  SessionDiffControllerOptions,
  SessionFileDiffSummary as SessionDiffFileSummary,
  SessionDiffSnapshot,
  SessionDiffStats,
  ToolExecutionInput
} from './types';

export class SessionDiffController {
  private currentSessionFile: string | undefined;
  private stats = emptySessionDiffStats();
  private refreshInFlight: RefreshInFlight | undefined;
  private refreshToken = 0;
  private readonly tracker: SessionDiffTracker;
  private fileSummaries: SessionDiffFileSummary[] = [];
  private fileSummariesLoading = false;
  private fileSummariesStale = true;
  private fileSummariesInFlight: Promise<void> | undefined;

  public constructor(private readonly options: SessionDiffControllerOptions) {
    this.currentSessionFile = options.initialSessionFile;
    this.tracker = new SessionDiffTracker(this.loadSnapshot(this.currentSessionFile));
    this.stats = this.tracker.getStats();
  }

  public getStats(): SessionDiffStats {
    return { ...this.stats };
  }

  public hasSessionFile(): boolean {
    return Boolean(this.currentSessionFile);
  }

  public getFileSummaries(): readonly SessionDiffFileSummary[] {
    return this.fileSummaries;
  }

  public getFileSummariesState(): {
    files: readonly SessionDiffFileSummary[];
    loading: boolean;
    stale: boolean;
  } {
    return {
      files: this.fileSummaries,
      loading: this.fileSummariesLoading,
      stale: this.fileSummariesStale
    };
  }

  public async refreshFileSummaries(): Promise<void> {
    if (!this.currentSessionFile) {
      this.fileSummaries = [];
      this.fileSummariesLoading = false;
      this.fileSummariesStale = false;
      return;
    }

    if (this.fileSummariesInFlight) {
      return this.fileSummariesInFlight;
    }

    const identity = this.getRefreshIdentity();
    this.fileSummariesLoading = true;

    const refresh = parseSessionBestEffortFileDiffsFromFile(this.currentSessionFile, this.tracker.snapshot())
      .then((result) => {
        if (!this.isCurrentRefresh(identity)) {
          return;
        }

        this.fileSummaries = result ? summarizeSessionFileDiffs(result.diffs) : [];
        this.fileSummariesLoading = false;
        this.fileSummariesStale = false;
        this.options.postState();
      })
      .catch(() => {
        if (this.isCurrentRefresh(identity)) {
          this.fileSummariesLoading = false;
          this.options.postState();
        }
      })
      .finally(() => {
        if (this.fileSummariesInFlight === refresh) {
          this.fileSummariesInFlight = undefined;
        }
      });

    this.fileSummariesInFlight = refresh;
    return refresh;
  }

  private invalidateFileSummaries(): void {
    this.fileSummariesStale = true;
  }

  public async refresh(): Promise<void> {
    const identity = this.getRefreshIdentity();

    if (this.refreshInFlight?.key === identity.key) {
      return this.refreshInFlight.promise;
    }

    const refresh = this.restoreStats(identity.sessionFile)
      .then((stats) => {
        if (!this.isCurrentRefresh(identity)) {
          return;
        }

        if (stats) {
          this.tracker.restore({ stats });
        }

        this.applyStats(this.tracker.getStats());
      })
      .finally(() => {
        if (this.refreshInFlight?.promise === refresh) {
          this.refreshInFlight = undefined;
        }
      });

    this.refreshInFlight = { key: identity.key, promise: refresh };
    return refresh;
  }

  public reset(sessionFile: string | undefined): void {
    this.refreshToken += 1;
    this.currentSessionFile = sessionFile;
    this.tracker.restore(this.loadSnapshot(sessionFile));
    this.stats = this.tracker.getStats();
    this.invalidateFileSummaries();
    void this.refresh();
  }

  public applySessionFile(sessionFile: string | undefined): void {
    const previousSessionFile = this.currentSessionFile;
    const currentSnapshot = this.tracker.snapshot();
    this.currentSessionFile = sessionFile;

    if (sessionFile !== previousSessionFile) {
      this.refreshToken += 1;
      this.fileSummaries = [];
    }

    this.invalidateFileSummaries();

    if (sessionFile && !previousSessionFile && hasSessionDiffStats(currentSnapshot.stats) && !this.loadSnapshot(sessionFile)) {
      this.saveSnapshot();
      return;
    }

    this.tracker.restore(this.loadSnapshot(sessionFile));
    this.stats = this.tracker.getStats();
    void this.refresh();
  }

  public addToolExecution(input: unknown): void {
    const stats = this.tracker.addToolExecution(input as ToolExecutionInput);
    this.applyStats(stats);
    this.invalidateFileSummaries();
  }

  public async recordWorkspaceFileChange(absolutePath: string): Promise<void> {
    if (!this.currentSessionFile) {
      return;
    }

    const trackedFile = await createTrackedSessionFile(this.options.getCwd?.(), absolutePath);

    if (!trackedFile || !this.tracker.addTrackedFile(trackedFile)) {
      return;
    }

    this.saveSnapshot();
    this.invalidateFileSummaries();
  }

  private applyStats(stats: SessionDiffStats): void {
    const addedLines = normalizeDiffLineCount(stats.addedLines);
    const removedLines = normalizeDiffLineCount(stats.removedLines);

    if (addedLines === this.stats.addedLines && removedLines === this.stats.removedLines) {
      return;
    }

    this.stats = { addedLines, removedLines };
    this.saveSnapshot();
    this.invalidateFileSummaries();
    this.options.postState();
  }

  private loadSnapshot(sessionFile: string | undefined): SessionDiffSnapshot | undefined {
    return sessionFile ? this.options.loadSnapshot?.(sessionFile) : undefined;
  }

  private async restoreStats(sessionFile: string | undefined): Promise<SessionDiffStats | undefined> {
    if (!sessionFile) {
      return undefined;
    }

    return this.options.restoreStatsFromSessionFile?.(sessionFile) ?? parseSessionDiffStatsFromFile(sessionFile);
  }

  private getRefreshIdentity(): RefreshIdentity {
    const sessionFile = this.currentSessionFile;
    const sessionGeneration = this.options.getSessionGeneration();
    const token = this.refreshToken;

    return {
      sessionFile,
      sessionGeneration,
      token,
      key: JSON.stringify([sessionFile, sessionGeneration, token])
    };
  }

  private isCurrentRefresh(identity: RefreshIdentity): boolean {
    return identity.sessionFile === this.currentSessionFile
      && identity.sessionGeneration === this.options.getSessionGeneration()
      && identity.token === this.refreshToken;
  }

  private saveSnapshot(): void {
    if (!this.currentSessionFile) {
      return;
    }

    this.options.saveSnapshot?.(this.currentSessionFile, this.tracker.snapshot());
  }
}

type RefreshIdentity = {
  key: string;
  sessionFile: string | undefined;
  sessionGeneration: number;
  token: number;
};

type RefreshInFlight = {
  key: string;
  promise: Promise<void>;
};

function hasSessionDiffStats(stats: SessionDiffStats | undefined): boolean {
  return Boolean(stats && (stats.addedLines > 0 || stats.removedLines > 0));
}
