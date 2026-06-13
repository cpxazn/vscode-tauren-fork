import * as vscode from 'vscode';
import type { PiSdkModule } from './piSdkLoader';

type SdkToolDefinition = NonNullable<
  Parameters<PiSdkModule['createAgentSessionFromServices']>[0]['customTools']
>[number];

/**
 * Creates VS Code bridge tools that give the Pi agent visibility into the
 * editor state, selection, diagnostics, and open editors — similar to what
 * pi-vscode provides via its terminal bridge extension.
 */
export function createVscodeBridgeTools(sdk: PiSdkModule): SdkToolDefinition[] {
  return [
    createEditorStateTool(sdk),
    createSelectionTool(sdk),
    createDiagnosticsTool(sdk),
    createOpenEditorsTool(sdk),
  ] as unknown as SdkToolDefinition[];
}

// ---------------------------------------------------------------------------
// Schema helpers
// ---------------------------------------------------------------------------

/** Schema for tools with no parameters. */
function emptyParams() {
  return { type: 'object' as const, properties: {}, additionalProperties: false };
}

/** Schema for tools with an optional filePath string parameter. */
function optionalFilePathParams() {
  return {
    type: 'object' as const,
    properties: {
      filePath: {
        type: 'string' as const,
        description: 'Optional absolute or workspace-relative file path',
      },
    },
    additionalProperties: false,
  };
}

// ---------------------------------------------------------------------------
// Tool: vscode_get_editor_state
// ---------------------------------------------------------------------------

function createEditorStateTool(sdk: PiSdkModule) {
  return sdk.defineTool({
    name: 'vscode_get_editor_state',
    label: 'VS Code Editor State',
    description:
      'Get the active editor, current selection, cached latest selection, workspace folders, and open editors from VS Code.',
    promptSnippet: 'Read current VS Code editor state, selection, and open editors.',
    promptGuidelines: [
      'Use VS Code bridge tools when the user asks about their current editor state, selection, diagnostics, symbols, definitions, hovers, references, or editor actions.',
      'Use vscode_apply_workspace_edit when you need VS Code to update open buffers with explicit range-based edits.',
      'Use vscode_format_document or vscode_format_range to apply formatter-generated edits through VS Code instead of shelling out to formatters for open or dirty files.',
    ],
    parameters: emptyParams(),
    execute: async () => {
      try {
        const activeEditor = vscode.window.activeTextEditor;
        const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
        const tabGroups = vscode.window.tabGroups.all;

        const openEditors: Array<{
          fileName: string;
          languageId: string;
          isDirty: boolean;
          isActive: boolean;
        }> = [];
        for (const group of tabGroups) {
          for (const tab of group.tabs) {
            const input = tab.input;
            if (input instanceof vscode.TabInputText) {
              const document = await tryGetDocument(input.uri);
              openEditors.push({
                fileName: input.uri.fsPath,
                languageId: document?.languageId ?? 'unknown',
                isDirty: document?.isDirty ?? false,
                isActive: activeEditor?.document.uri.toString() === input.uri.toString(),
              });
            }
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  activeEditor: activeEditor
                    ? {
                        fileName: activeEditor.document.fileName,
                        languageId: activeEditor.document.languageId,
                        isDirty: activeEditor.document.isDirty,
                        selection: serializeSelection(activeEditor.selection),
                      }
                    : undefined,
                  openEditors,
                  workspaceFolders: workspaceFolders.map((f) => ({
                    name: f.name,
                    filePath: f.uri.fsPath,
                  })),
                },
                null,
                2,
              ),
            },
          ],
          details: {},
        };
      } catch (error) {
        return errorResult(`Error getting editor state: ${errorMessage(error)}`);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Tool: vscode_get_selection
// ---------------------------------------------------------------------------

function createSelectionTool(sdk: PiSdkModule) {
  return sdk.defineTool({
    name: 'vscode_get_selection',
    label: 'VS Code Current Selection',
    description:
      'Get the current VS Code editor selection, including text, file path, and coordinates.',
    promptSnippet: 'Read the exact active or latest cached VS Code selection and selected text.',
    parameters: emptyParams(),
    execute: async () => {
      try {
        const editor = vscode.window.activeTextEditor;
        if (!editor) {
          return {
            content: [{ type: 'text', text: JSON.stringify({ error: 'No active editor' }) }],
            details: {},
          };
        }

        const selection = editor.selection;
        const text = editor.document.getText(selection);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  fileName: editor.document.fileName,
                  languageId: editor.document.languageId,
                  selection: serializeSelection(selection),
                  text,
                },
                null,
                2,
              ),
            },
          ],
          details: {},
        };
      } catch (error) {
        return errorResult(`Error getting selection: ${errorMessage(error)}`);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Tool: vscode_get_diagnostics
// ---------------------------------------------------------------------------

function createDiagnosticsTool(sdk: PiSdkModule) {
  return sdk.defineTool({
    name: 'vscode_get_diagnostics',
    label: 'VS Code Diagnostics',
    description:
      'Get VS Code diagnostics (LSP, lint, or type errors) for a file or the full workspace.',
    promptSnippet: 'Read current VS Code diagnostics for a file or the workspace.',
    parameters: optionalFilePathParams(),
    execute: async (_toolCallId, params: { filePath?: string }) => {
      try {
        if (params.filePath) {
          // Try to find the URI from the file path
          const uri = resolveFileUri(params.filePath);
          if (!uri) {
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    error: `File not found in workspace: ${params.filePath}`,
                  }),
                },
              ],
              details: {},
            };
          }
          const diagnostics = vscode.languages.getDiagnostics(uri);
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  { filePath: params.filePath, diagnostics: serializeDiagnostics(diagnostics) },
                  null,
                  2,
                ),
              },
            ],
            details: {},
          };
        }

        // Return diagnostics for all files (workspace-wide)
        const allDiagnostics = vscode.languages.getDiagnostics();
        const result: Record<string, unknown> = {};
        let totalErrors = 0;
        let totalWarnings = 0;

        for (const [uri, diagnostics] of allDiagnostics) {
          const filePath = uri.fsPath;
          const serialized = serializeDiagnostics(diagnostics);
          if (serialized.length > 0) {
            result[filePath] = serialized;
            for (const d of serialized) {
              if (d.severity === 'error') totalErrors++;
              else if (d.severity === 'warning') totalWarnings++;
            }
          }
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  summary: { totalErrors, totalWarnings, totalFiles: Object.keys(result).length },
                  diagnostics: result,
                },
                null,
                2,
              ),
            },
          ],
          details: {},
        };
      } catch (error) {
        return errorResult(`Error getting diagnostics: ${errorMessage(error)}`);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Tool: vscode_get_open_editors
// ---------------------------------------------------------------------------

function createOpenEditorsTool(sdk: PiSdkModule) {
  return sdk.defineTool({
    name: 'vscode_get_open_editors',
    label: 'VS Code Open Editors',
    description:
      'List open editors and tabs in VS Code, including which one is active and whether files are dirty.',
    parameters: emptyParams(),
    execute: async () => {
      try {
        const activeEditor = vscode.window.activeTextEditor;
        const tabGroups = vscode.window.tabGroups.all;
        const editors: Array<{
          fileName: string;
          languageId: string;
          isDirty: boolean;
          isActive: boolean;
        }> = [];

        for (const group of tabGroups) {
          for (const tab of group.tabs) {
            const input = tab.input;
            if (input instanceof vscode.TabInputText) {
              const document = await tryGetDocument(input.uri);
              editors.push({
                fileName: input.uri.fsPath,
                languageId: document?.languageId ?? 'unknown',
                isDirty: document?.isDirty ?? false,
                isActive: activeEditor?.document.uri.toString() === input.uri.toString(),
              });
            }
          }
        }

        return {
          content: [{ type: 'text', text: JSON.stringify(editors, null, 2) }],
          details: {},
        };
      } catch (error) {
        return errorResult(`Error getting open editors: ${errorMessage(error)}`);
      }
    },
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function serializeSelection(
  selection: vscode.Selection,
): {
  start: { line: number; character: number };
  end: { line: number; character: number };
  isEmpty: boolean;
  selectedLineCount: number;
  selectedCharacterCount: number;
} {
  return {
    start: { line: selection.start.line, character: selection.start.character },
    end: { line: selection.end.line, character: selection.end.character },
    isEmpty: selection.isEmpty,
    selectedLineCount: Math.abs(selection.end.line - selection.start.line) + 1,
    selectedCharacterCount: Math.abs(selection.end.character - selection.start.character),
  };
}

function serializeDiagnostics(
  diagnostics: readonly vscode.Diagnostic[],
): Array<{
  message: string;
  severity: 'error' | 'warning' | 'info' | 'hint';
  line: number;
  character: number;
  endLine?: number;
  endCharacter?: number;
  source?: string;
  code?: string | number;
}> {
  return diagnostics.map((d) => ({
    message: d.message,
    severity: severityToString(d.severity),
    line: d.range.start.line,
    character: d.range.start.character,
    endLine: d.range.end.line,
    endCharacter: d.range.end.character,
    ...(d.source ? { source: d.source } : {}),
    ...(d.code ? { code: typeof d.code === 'object' ? d.code.value : d.code } : {}),
  }));
}

function severityToString(severity: vscode.DiagnosticSeverity): 'error' | 'warning' | 'info' | 'hint' {
  switch (severity) {
    case vscode.DiagnosticSeverity.Error:
      return 'error';
    case vscode.DiagnosticSeverity.Warning:
      return 'warning';
    case vscode.DiagnosticSeverity.Information:
      return 'info';
    case vscode.DiagnosticSeverity.Hint:
      return 'hint';
    default:
      return 'info';
  }
}

function resolveFileUri(filePath: string): vscode.Uri | undefined {
  // Try as-is first
  if (filePath.startsWith('/') || filePath.match(/^[a-zA-Z]:\\/)) {
    const uri = vscode.Uri.file(filePath);
    // Check if any workspace folder matches or file exists
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (uri.fsPath.startsWith(folder.uri.fsPath)) return uri;
    }
  }

  // Try resolving relative to workspace roots
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const uri = vscode.Uri.joinPath(folder.uri, filePath);
    return uri;
  }

  return undefined;
}

async function tryGetDocument(uri: vscode.Uri): Promise<vscode.TextDocument | undefined> {
  try {
    return await vscode.workspace.openTextDocument(uri);
  } catch {
    return undefined;
  }
}

function errorResult(message: string) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ error: message }) }],
    details: {},
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
