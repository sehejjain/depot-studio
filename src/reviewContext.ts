import * as v from "vscode";
import type { History } from "./history";
import type { Session } from "./session";
import { Item } from "./views";

const documentUri = v.Uri.from({
  scheme: "p4-review-context",
  path: "/Pinned Perforce Context.json",
});
const toolName = "p4Workbench_readReviewContext";

export class ReviewContext
  implements v.TextDocumentContentProvider, v.Disposable
{
  private readonly changes = new v.EventEmitter<v.Uri>();
  readonly onDidChange = this.changes.event;
  private readonly status = v.window.createStatusBarItem(
    v.StatusBarAlignment.Left,
    29,
  );
  private readonly subscriptions: v.Disposable[] = [];
  private pin?: { generation: number; json: string };
  private request = 0;

  constructor(
    private s: Session,
    private h: History,
  ) {
    this.status.text = "$(pinned) P4 review context";
    this.status.name = "Pinned Perforce review context";
    this.status.command = "p4Workbench.showReviewContext";
    this.status.tooltip = "Inspect the Perforce metadata available to chat";
    this.subscriptions.push(
      v.workspace.registerTextDocumentContentProvider(documentUri.scheme, this),
      s.changed.event(() => {
        if (this.pin && this.pin.generation !== s.generation) void this.clear();
      }),
    );
    if (v.lm?.registerTool) {
      this.subscriptions.push(
        v.lm.registerTool<Record<string, never>>(toolName, {
          invoke: async (options, token) => {
            if (token.isCancellationRequested) throw new v.CancellationError();
            if (Object.keys(options.input ?? {}).length)
              throw new Error("This tool takes no arguments.");
            return new v.LanguageModelToolResult([
              new v.LanguageModelTextPart(this.read()),
            ]);
          },
        }),
      );
    }
  }

  async capture(target?: Item | v.Uri) {
    const request = ++this.request;
    const editor = v.window.activeTextEditor;
    const cwd = await this.s.directory();
    if (!cwd || request !== this.request) return;
    this.s.validate(cwd);
    const generation = this.s.generation;
    let snapshot;
    if (target instanceof Item) {
      const file = target.incoming;
      if (!file || file.generation !== generation || file.cwd !== cwd)
        throw new Error(
          "Refresh the integration preview and pin the file again.",
        );
      snapshot = {
        kind: "branchIntegration",
        mapping: file.branch,
        direction: file.reverse ? "reverse" : "forward",
        source: { depotFile: file.source, revision: "#" + file.endFromRev },
        target: { depotFile: file.target },
        action: file.action,
      };
    } else {
      if (
        !editor ||
        (target && target.toString() !== editor.document.uri.toString())
      )
        throw new Error("Select the lines to pin in the active Perforce file.");
      snapshot = await v.window.withProgress(
        {
          location: v.ProgressLocation.Notification,
          title: "Reading Perforce line origins",
          cancellable: true,
        },
        async (_, token) => {
          const controller = new AbortController();
          const sub = token.onCancellationRequested(() => controller.abort());
          try {
            if (!token.isCancellationRequested)
              return await this.h.lineContext(editor, controller.signal);
          } catch (error) {
            if (!token.isCancellationRequested) throw error;
          } finally {
            sub.dispose();
          }
        },
      );
      if (!snapshot) return;
    }
    if (request !== this.request || this.s.generation !== generation)
      throw new Error("The selected review context changed. Pin it again.");
    this.pin = { generation, json: JSON.stringify(snapshot, null, 2) };
    this.changes.fire(documentUri);
    this.status.show();
    await v.commands.executeCommand(
      "setContext",
      "p4Workbench.hasPinnedContext",
      true,
    );
    return snapshot;
  }

  private read() {
    if (
      !this.pin ||
      this.pin.generation !== this.s.generation ||
      !v.workspace.isTrusted
    )
      throw new Error(
        "Pin a Perforce review context in the editor or branch preview first.",
      );
    return this.pin.json;
  }
  provideTextDocumentContent() {
    return this.pin?.generation === this.s.generation && v.workspace.isTrusted
      ? this.pin.json
      : "{}";
  }
  async show() {
    this.read();
    return v.window.showTextDocument(
      await v.workspace.openTextDocument(documentUri),
      { preview: false },
    );
  }
  async copy() {
    await v.env.clipboard.writeText(this.read());
    void v.window.setStatusBarMessage(
      "Copied pinned Perforce review context",
      3000,
    );
  }
  async clear() {
    this.request++;
    this.pin = undefined;
    this.status.hide();
    this.changes.fire(documentUri);
    await v.commands.executeCommand(
      "setContext",
      "p4Workbench.hasPinnedContext",
      false,
    );
  }
  dispose() {
    this.request++;
    this.pin = undefined;
    for (const item of this.subscriptions) item.dispose();
    this.status.dispose();
    this.changes.dispose();
  }
}
