import * as vscode from 'vscode';
import { getSessionDiffDocumentContext } from '../diff/sessionDiffUri';

/**
 * Represents the current state of the VS Code editor for context pinning.
 */
export type EditorWatchState = {
  /** Active file path (workspace-relative), or undefined if no editor. */
  activeFilePath: string | undefined;
  /** File basename for display. */
  activeFileBasename: string | undefined;
  /** Language ID. */
  activeFileLanguageId: string | undefined;
  /** Selected text, or undefined if selection is empty. */
  selectionText: string | undefined;
  /** 1-based start line of selection. */
  selectionStartLine: number | undefined;
  /** 1-based end line of selection. */
  selectionEndLine: number | undefined;
};

/**
 * Watches the VS Code active editor and fires callbacks when the editor
 * state relevant for context pinning changes (active file or selection).
 */
export class EditorContextWatcher {
  private disposables: vscode.Disposable[] = [];
  private currentState: EditorWatchState = {
    activeFilePath: undefined,
    activeFileBasename: undefined,
    activeFileLanguageId: undefined,
    selectionText: undefined,
    selectionStartLine: undefined,
    selectionEndLine: undefined,
  };

  public constructor(
    private readonly onStateChanged: (state: EditorWatchState) => void,
    private readonly debounceMs = 200,
  ) {
    this.disposables.push(
      vscode.window.onDidChangeTextEditorSelection((event) => {
        this.handleEditorChange(event.textEditor);
      }),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        if (editor) {
          this.handleEditorChange(editor);
        } else {
          this.handleNoEditor();
        }
      }),
    );

    // Initial snapshot
    if (vscode.window.activeTextEditor) {
      this.handleEditorChange(vscode.window.activeTextEditor);
    }
  }

  public dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables = [];
  }

  /** Force a re-scan of the current editor state. */
  public refresh(): void {
    const editor = vscode.window.activeTextEditor;
    if (editor) {
      this.handleEditorChange(editor);
    } else {
      this.handleNoEditor();
    }
  }

  private editorChangeTimer: ReturnType<typeof setTimeout> | undefined;

  private handleEditorChange(editor: vscode.TextEditor): void {
    if (this.editorChangeTimer) {
      clearTimeout(this.editorChangeTimer);
    }
    this.editorChangeTimer = setTimeout(() => {
      this.editorChangeTimer = undefined;
      this.computeAndPublish(editor);
    }, this.debounceMs);
  }

  private handleNoEditor(): void {
    this.publish({
      activeFilePath: undefined,
      activeFileBasename: undefined,
      activeFileLanguageId: undefined,
      selectionText: undefined,
      selectionStartLine: undefined,
      selectionEndLine: undefined,
    });
  }

  private computeAndPublish(editor: vscode.TextEditor): void {
    const document = editor.document;
    const diffContext = getSessionDiffDocumentContext(document.uri);
    const filePath = diffContext?.path ?? this.getDocumentPath(document);

    if (!filePath) {
      this.handleNoEditor();
      return;
    }

    const basename = this.getBasename(filePath);
    const firstSelection = editor.selection;

    if (firstSelection.isEmpty) {
      this.publish({
        activeFilePath: filePath,
        activeFileBasename: basename,
        activeFileLanguageId: document.languageId,
        selectionText: undefined,
        selectionStartLine: undefined,
        selectionEndLine: undefined,
      });
      return;
    }

    const text = document.getText(firstSelection);
    const lineRange = this.getSelectedLineRange(firstSelection);

    this.publish({
      activeFilePath: filePath,
      activeFileBasename: basename,
      activeFileLanguageId: document.languageId,
      selectionText: text.trim() ? text : undefined,
      selectionStartLine: lineRange.startLine,
      selectionEndLine: lineRange.endLine,
    });
  }

  private publish(state: EditorWatchState): void {
    // Only fire if something actually changed
    if (!this.statesEqual(this.currentState, state)) {
      this.currentState = state;
      this.onStateChanged(state);
    }
  }

  private statesEqual(a: EditorWatchState, b: EditorWatchState): boolean {
    return a.activeFilePath === b.activeFilePath
      && a.selectionText === b.selectionText
      && a.selectionStartLine === b.selectionStartLine
      && a.selectionEndLine === b.selectionEndLine;
  }

  private getDocumentPath(document: vscode.TextDocument): string | undefined {
    if (document.uri.scheme === 'file') {
      return vscode.workspace.asRelativePath(document.uri, false);
    }
    return document.uri.toString(true);
  }

  private getBasename(filePath: string): string {
    const normalized = filePath.replace(/\\/g, '/');
    const lastSlash = normalized.lastIndexOf('/');
    return lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
  }

  private getSelectedLineRange(selection: vscode.Selection): { startLine: number; endLine: number } {
    let endLine = selection.end.line;
    if (selection.end.character === 0 && selection.end.line > selection.start.line) {
      endLine -= 1;
    }
    endLine = Math.max(selection.start.line, endLine);
    return {
      startLine: selection.start.line + 1,
      endLine: endLine + 1,
    };
  }
}
