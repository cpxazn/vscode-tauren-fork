import { promises as fs } from 'node:fs';
import * as vscode from 'vscode';

export type LiveAgentChangesControllerOptions = {
  isEnabled: () => boolean;
  showNotification: (message: string, notifyType: string) => void;
};

type PendingAgentFile = {
  uri: vscode.Uri;
  existed: boolean;
  originalContent: string;
};

type LineHunk = {
  originalStart: number;
  originalEnd: number;
  modifiedStart: number;
  modifiedEnd: number;
};

const maxExactDiffCells = 1_000_000;

export class LiveAgentChangesController implements vscode.Disposable, vscode.CodeLensProvider {
  private readonly pendingFiles = new Map<string, PendingAgentFile>();
  private readonly modifiedDecoration: vscode.TextEditorDecorationType;
  private readonly deletionDecoration: vscode.TextEditorDecorationType;
  private readonly codeLensEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeCodeLenses = this.codeLensEmitter.event;
  private readonly disposables: vscode.Disposable[];

  public constructor(private readonly options: LiveAgentChangesControllerOptions) {
    this.modifiedDecoration = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: 'rgba(46, 160, 67, 0.18)',
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Right
    });
    this.deletionDecoration = vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.deletedForeground'),
      overviewRulerLane: vscode.OverviewRulerLane.Right,
      after: {
        contentText: '  Tauren removed lines',
        color: new vscode.ThemeColor('descriptionForeground'),
        fontStyle: 'italic'
      }
    });
    this.disposables = [
      this.modifiedDecoration,
      this.deletionDecoration,
      this.codeLensEmitter,
      vscode.languages.registerCodeLensProvider({ scheme: 'file' }, this),
      vscode.window.onDidChangeVisibleTextEditors(() => this.refreshVisibleEditors()),
      vscode.workspace.onDidChangeTextDocument((event) => {
        this.refreshEditorForUri(event.document.uri);
        this.codeLensEmitter.fire();
      })
    ];
  }

  public dispose(): void {
    this.clearDecorations();

    for (const disposable of this.disposables) {
      disposable.dispose();
    }

    this.pendingFiles.clear();
  }

  public async beforeMutation(absolutePath: string): Promise<void> {
    if (!this.options.isEnabled()) {
      return;
    }

    const uri = vscode.Uri.file(absolutePath);
    const key = uri.toString();

    if (this.pendingFiles.has(key)) {
      return;
    }

    const original = await readFileSnapshot(uri);
    this.pendingFiles.set(key, {
      uri,
      existed: original.existed,
      originalContent: original.content
    });
    this.codeLensEmitter.fire();
  }

  public async afterMutation(absolutePath: string): Promise<void> {
    if (!this.options.isEnabled()) {
      return;
    }

    this.refreshEditorForUri(vscode.Uri.file(absolutePath));
    this.codeLensEmitter.fire();
  }

  public provideCodeLenses(document: vscode.TextDocument): vscode.ProviderResult<vscode.CodeLens[]> {
    const pending = this.pendingFiles.get(document.uri.toString());

    if (!this.options.isEnabled() || document.uri.scheme !== 'file' || !pending) {
      return [];
    }

    const hunks = computeLineHunks(pending.originalContent, document.getText());
    const firstHunkRange = hunkToRange(hunks[0], document.lineCount) ?? new vscode.Range(0, 0, 0, 0);
    const lenses = [
      new vscode.CodeLens(firstHunkRange, {
        title: 'Keep file changes',
        command: 'tauren.keepCurrentFileAgentChanges',
        arguments: [document.uri]
      }),
      new vscode.CodeLens(firstHunkRange, {
        title: 'Discard file changes',
        command: 'tauren.discardCurrentFileAgentChanges',
        arguments: [document.uri]
      })
    ];

    hunks.forEach((hunk, index) => {
      const range = hunkToRange(hunk, document.lineCount) ?? firstHunkRange;
      lenses.push(
        new vscode.CodeLens(range, {
          title: 'Keep hunk',
          command: 'tauren.keepAgentChangeHunk',
          arguments: [document.uri, index, hunk]
        }),
        new vscode.CodeLens(range, {
          title: 'Discard hunk',
          command: 'tauren.discardAgentChangeHunk',
          arguments: [document.uri, index, hunk]
        })
      );
    });

    return lenses;
  }

  public handleConfigurationChanged(): void {
    if (this.options.isEnabled()) {
      this.refreshVisibleEditors();
      this.codeLensEmitter.fire();
      return;
    }

    this.pendingFiles.clear();
    this.clearDecorations();
    this.codeLensEmitter.fire();
  }

  public keepAll(): void {
    if (this.pendingFiles.size === 0) {
      this.options.showNotification('No pending Tauren agent changes to keep.', 'info');
      return;
    }

    this.pendingFiles.clear();
    this.clearDecorations();
    this.codeLensEmitter.fire();
    this.options.showNotification('Kept Tauren agent changes.', 'info');
  }

  public keepFile(uri?: vscode.Uri): void {
    const pending = this.getPendingFileForUri(uri);

    if (!pending) {
      this.options.showNotification('No pending Tauren agent changes for this file.', 'info');
      return;
    }

    this.pendingFiles.delete(pending.uri.toString());
    this.refreshEditorForUri(pending.uri);
    this.codeLensEmitter.fire();
    this.options.showNotification(`Kept Tauren agent changes in ${pending.uri.fsPath}.`, 'info');
  }

  public async discardFile(uri?: vscode.Uri): Promise<void> {
    const pending = this.getPendingFileForUri(uri);

    if (!pending) {
      this.options.showNotification('No pending Tauren agent changes for this file.', 'info');
      return;
    }

    await restorePendingFile(pending);
    this.pendingFiles.delete(pending.uri.toString());
    this.refreshEditorForUri(pending.uri);
    this.codeLensEmitter.fire();
    this.options.showNotification(`Discarded Tauren agent changes in ${pending.uri.fsPath}.`, 'info');
  }

  public async keepHunk(uri: vscode.Uri | undefined, hunkIndex: number | undefined, expectedHunk?: unknown): Promise<void> {
    const pending = this.getPendingFileForUri(uri);
    const document = pending ? await tryOpenTextDocument(pending.uri) : undefined;

    if (!pending || !document || typeof hunkIndex !== 'number') {
      this.options.showNotification('No pending Tauren agent hunk to keep.', 'info');
      return;
    }

    const hunk = computeLineHunks(pending.originalContent, document.getText())[hunkIndex];

    if (!hunk) {
      this.options.showNotification('That Tauren agent hunk is no longer available.', 'info');
      return;
    }

    if (isStaleHunk(expectedHunk, hunk)) {
      this.options.showNotification('That Tauren agent hunk changed. Refresh the code lens and try again.', 'warning');
      return;
    }

    pending.originalContent = applyHunkToOriginalBaseline(pending.originalContent, document.getText(), hunk);
    this.clearIfFileHasNoPendingDiff(pending, document.getText());
    this.refreshEditorForUri(pending.uri);
    this.codeLensEmitter.fire();
  }

  public async discardHunk(uri: vscode.Uri | undefined, hunkIndex: number | undefined, expectedHunk?: unknown): Promise<void> {
    const pending = this.getPendingFileForUri(uri);
    const document = pending ? await tryOpenTextDocument(pending.uri) : undefined;

    if (!pending || !document || typeof hunkIndex !== 'number') {
      this.options.showNotification('No pending Tauren agent hunk to discard.', 'info');
      return;
    }

    const currentContent = document.getText();
    const hunk = computeLineHunks(pending.originalContent, currentContent)[hunkIndex];

    if (!hunk) {
      this.options.showNotification('That Tauren agent hunk is no longer available.', 'info');
      return;
    }

    if (isStaleHunk(expectedHunk, hunk)) {
      this.options.showNotification('That Tauren agent hunk changed. Refresh the code lens and try again.', 'warning');
      return;
    }

    const revertedContent = discardHunkFromModifiedContent(pending.originalContent, currentContent, hunk);
    await replaceDocumentContent(document, revertedContent);
    this.clearIfFileHasNoPendingDiff(pending, revertedContent);
    this.refreshEditorForUri(pending.uri);
    this.codeLensEmitter.fire();
  }

  public async discardAll(): Promise<void> {
    if (this.pendingFiles.size === 0) {
      this.options.showNotification('No pending Tauren agent changes to discard.', 'info');
      return;
    }

    const files = Array.from(this.pendingFiles.values());

    for (const file of files) {
      await restorePendingFile(file);
    }

    this.pendingFiles.clear();
    this.clearDecorations();
    this.codeLensEmitter.fire();
    this.options.showNotification('Discarded Tauren agent changes.', 'info');
  }

  private getPendingFileForUri(uri: vscode.Uri | undefined): PendingAgentFile | undefined {
    const targetUri = uri ?? vscode.window.activeTextEditor?.document.uri;

    if (!targetUri) {
      return undefined;
    }

    return this.pendingFiles.get(targetUri.toString());
  }

  private clearIfFileHasNoPendingDiff(pending: PendingAgentFile, currentContent: string): void {
    if (pending.originalContent === currentContent) {
      this.pendingFiles.delete(pending.uri.toString());
    }
  }

  private refreshVisibleEditors(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      this.refreshEditor(editor);
    }
  }

  private refreshEditorForUri(uri: vscode.Uri): void {
    for (const editor of vscode.window.visibleTextEditors) {
      if (editor.document.uri.toString() === uri.toString()) {
        this.refreshEditor(editor);
      }
    }
  }

  private refreshEditor(editor: vscode.TextEditor): void {
    const pending = this.pendingFiles.get(editor.document.uri.toString());

    if (!pending || !this.options.isEnabled()) {
      editor.setDecorations(this.modifiedDecoration, []);
      editor.setDecorations(this.deletionDecoration, []);
      return;
    }

    const currentContent = editor.document.getText();

    if (pending.originalContent === currentContent) {
      this.pendingFiles.delete(editor.document.uri.toString());
      editor.setDecorations(this.modifiedDecoration, []);
      editor.setDecorations(this.deletionDecoration, []);
      this.codeLensEmitter.fire();
      return;
    }

    const ranges = computeChangedLineRanges(pending.originalContent, currentContent, editor.document.lineCount);
    editor.setDecorations(this.modifiedDecoration, ranges.modified);
    editor.setDecorations(this.deletionDecoration, ranges.deleted);
  }

  private clearDecorations(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(this.modifiedDecoration, []);
      editor.setDecorations(this.deletionDecoration, []);
    }
  }
}

async function readFileSnapshot(uri: vscode.Uri): Promise<{ existed: boolean; content: string }> {
  try {
    const stat = await fs.stat(uri.fsPath);

    if (!stat.isFile()) {
      return { existed: false, content: '' };
    }

    return { existed: true, content: await fs.readFile(uri.fsPath, 'utf8') };
  } catch {
    return { existed: false, content: '' };
  }
}

async function restorePendingFile(file: PendingAgentFile): Promise<void> {
  if (!file.existed) {
    try {
      await vscode.workspace.fs.delete(file.uri);
    } catch {
      // The file may already have been removed by the user or by another tool.
    }
    return;
  }

  const document = await tryOpenTextDocument(file.uri);

  if (document) {
    await replaceDocumentContent(document, file.originalContent);
    return;
  }

  const edit = new vscode.WorkspaceEdit();
  edit.createFile(file.uri, { ignoreIfExists: true });
  edit.replace(file.uri, new vscode.Range(0, 0, 0, 0), file.originalContent);

  const applied = await vscode.workspace.applyEdit(edit);

  if (!applied) {
    throw new Error(`Could not restore ${file.uri.fsPath}`);
  }
}

async function replaceDocumentContent(document: vscode.TextDocument, content: string): Promise<void> {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, fullDocumentRange(document), content);

  const applied = await vscode.workspace.applyEdit(edit);

  if (!applied) {
    throw new Error(`Could not update ${document.uri.fsPath}`);
  }
}

async function tryOpenTextDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
  try {
    return await vscode.workspace.openTextDocument(uri);
  } catch {
    return undefined;
  }
}

function fullDocumentRange(document: vscode.TextDocument): vscode.Range {
  const lastLine = Math.max(0, document.lineCount - 1);
  const lastCharacter = document.lineAt(lastLine).text.length;
  return new vscode.Range(0, 0, lastLine, lastCharacter);
}

function computeChangedLineRanges(
  originalContent: string,
  modifiedContent: string,
  documentLineCount: number
): { modified: vscode.Range[]; deleted: vscode.Range[] } {
  const hunks = computeLineHunks(originalContent, modifiedContent);
  return {
    modified: hunks
      .filter((hunk) => hunk.modifiedEnd > hunk.modifiedStart)
      .map((hunk) => new vscode.Range(
        clampLine(hunk.modifiedStart, documentLineCount),
        0,
        clampLine(hunk.modifiedEnd - 1, documentLineCount),
        Number.MAX_SAFE_INTEGER
      )),
    deleted: hunks
      .filter((hunk) => hunk.originalEnd - hunk.originalStart > hunk.modifiedEnd - hunk.modifiedStart)
      .map((hunk) => new vscode.Range(
        clampLine(hunk.modifiedStart, documentLineCount),
        0,
        clampLine(hunk.modifiedStart, documentLineCount),
        Number.MAX_SAFE_INTEGER
      ))
  };
}

function hunkToRange(hunk: LineHunk | undefined, documentLineCount: number): vscode.Range | undefined {
  if (!hunk) {
    return undefined;
  }

  const start = clampLine(hunk.modifiedStart, documentLineCount);
  const end = hunk.modifiedEnd > hunk.modifiedStart
    ? clampLine(hunk.modifiedEnd - 1, documentLineCount)
    : start;
  return new vscode.Range(start, 0, end, Number.MAX_SAFE_INTEGER);
}

function isStaleHunk(expectedHunk: unknown, actualHunk: LineHunk): boolean {
  return isLineHunk(expectedHunk) && !areLineHunksEqual(expectedHunk, actualHunk);
}

function isLineHunk(value: unknown): value is LineHunk {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate.originalStart === 'number'
    && typeof candidate.originalEnd === 'number'
    && typeof candidate.modifiedStart === 'number'
    && typeof candidate.modifiedEnd === 'number';
}

function areLineHunksEqual(left: LineHunk, right: LineHunk): boolean {
  return left.originalStart === right.originalStart
    && left.originalEnd === right.originalEnd
    && left.modifiedStart === right.modifiedStart
    && left.modifiedEnd === right.modifiedEnd;
}

function computeLineHunks(originalContent: string, modifiedContent: string): LineHunk[] {
  if (originalContent === modifiedContent) {
    return [];
  }

  const originalLines = splitLines(originalContent);
  const modifiedLines = splitLines(modifiedContent);

  if (originalLines.length * modifiedLines.length > maxExactDiffCells) {
    return computeSingleFallbackHunk(originalLines, modifiedLines);
  }

  const dp = Array.from({ length: originalLines.length + 1 }, () => new Array<number>(modifiedLines.length + 1).fill(0));

  for (let originalIndex = originalLines.length - 1; originalIndex >= 0; originalIndex -= 1) {
    for (let modifiedIndex = modifiedLines.length - 1; modifiedIndex >= 0; modifiedIndex -= 1) {
      dp[originalIndex][modifiedIndex] = originalLines[originalIndex] === modifiedLines[modifiedIndex]
        ? dp[originalIndex + 1][modifiedIndex + 1] + 1
        : Math.max(dp[originalIndex + 1][modifiedIndex], dp[originalIndex][modifiedIndex + 1]);
    }
  }

  const hunks: LineHunk[] = [];
  let originalIndex = 0;
  let modifiedIndex = 0;
  let openHunk: Pick<LineHunk, 'originalStart' | 'modifiedStart'> | undefined;

  const open = () => {
    openHunk ??= { originalStart: originalIndex, modifiedStart: modifiedIndex };
  };
  const close = () => {
    if (!openHunk) {
      return;
    }

    hunks.push({
      originalStart: openHunk.originalStart,
      originalEnd: originalIndex,
      modifiedStart: openHunk.modifiedStart,
      modifiedEnd: modifiedIndex
    });
    openHunk = undefined;
  };

  while (originalIndex < originalLines.length || modifiedIndex < modifiedLines.length) {
    if (
      originalIndex < originalLines.length
      && modifiedIndex < modifiedLines.length
      && originalLines[originalIndex] === modifiedLines[modifiedIndex]
    ) {
      close();
      originalIndex += 1;
      modifiedIndex += 1;
      continue;
    }

    open();

    if (
      modifiedIndex >= modifiedLines.length
      || (originalIndex < originalLines.length && dp[originalIndex + 1][modifiedIndex] >= dp[originalIndex][modifiedIndex + 1])
    ) {
      originalIndex += 1;
    } else {
      modifiedIndex += 1;
    }
  }

  close();
  return hunks;
}

function computeSingleFallbackHunk(originalLines: string[], modifiedLines: string[]): LineHunk[] {
  let prefix = 0;

  while (prefix < originalLines.length && prefix < modifiedLines.length && originalLines[prefix] === modifiedLines[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < originalLines.length - prefix
    && suffix < modifiedLines.length - prefix
    && originalLines[originalLines.length - suffix - 1] === modifiedLines[modifiedLines.length - suffix - 1]
  ) {
    suffix += 1;
  }

  return [{
    originalStart: prefix,
    originalEnd: originalLines.length - suffix,
    modifiedStart: prefix,
    modifiedEnd: modifiedLines.length - suffix
  }];
}

function applyHunkToOriginalBaseline(originalContent: string, modifiedContent: string, hunk: LineHunk): string {
  const originalLines = splitLines(originalContent);
  const modifiedLines = splitLines(modifiedContent);
  const eol = detectEol(modifiedContent) ?? detectEol(originalContent);
  return [
    ...originalLines.slice(0, hunk.originalStart),
    ...modifiedLines.slice(hunk.modifiedStart, hunk.modifiedEnd),
    ...originalLines.slice(hunk.originalEnd)
  ].join(eol);
}

function discardHunkFromModifiedContent(originalContent: string, modifiedContent: string, hunk: LineHunk): string {
  const originalLines = splitLines(originalContent);
  const modifiedLines = splitLines(modifiedContent);
  const eol = detectEol(modifiedContent) ?? detectEol(originalContent);
  return [
    ...modifiedLines.slice(0, hunk.modifiedStart),
    ...originalLines.slice(hunk.originalStart, hunk.originalEnd),
    ...modifiedLines.slice(hunk.modifiedEnd)
  ].join(eol);
}

function splitLines(content: string): string[] {
  if (content.length === 0) {
    return [];
  }

  return content.split(/\r?\n/);
}

function detectEol(content: string): string {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function clampLine(line: number, documentLineCount: number): number {
  return Math.max(0, Math.min(Math.max(0, documentLineCount - 1), line));
}

export const liveAgentChangesInternals = {
  computeLineHunks,
  applyHunkToOriginalBaseline,
  discardHunkFromModifiedContent,
  isStaleHunk
};
