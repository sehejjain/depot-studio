import * as v from "vscode";
import * as path from "node:path";
import { History } from "./history";
import { Session, firstLine } from "./session";
import type { Row } from "./p4";

type FileHistory = {
  cwd: string;
  depot: string;
  head: number;
  row?: Row;
  shown?: v.Uri;
};

export class TimeLapse implements v.WebviewViewProvider {
  private view?: v.WebviewView;
  private file?: FileHistory;
  private sequence = 0;
  constructor(
    private s: Session,
    private h: History,
  ) {}
  async open(uri?: v.Uri) {
    if (!this.s.cwd && !(await this.s.directory())) return;
    const sequence = ++this.sequence;
    const source = v.window.activeTextEditor;
    const chosen = uri ?? source?.document.uri;
    const file = await this.h.file(chosen);
    const [latest] = await this.h.list(file.cwd, file.depot, 1);
    if (!latest) throw new Error("This file has no submitted revisions.");
    if (sequence !== this.sequence) return;
    this.file = { cwd: file.cwd, depot: file.depot, head: Number(latest.rev) };
    const result = await this.select(
      Number(file.rev) || Number(latest.rev),
      chosen?.toString() === source?.document.uri.toString()
        ? source
        : undefined,
    ).catch(async (e) => {
      if (
        this.file?.cwd === file.cwd &&
        this.file?.depot === file.depot &&
        !this.file.row
      )
        await this.close();
      throw e;
    });
    if (!result) return;
    await v.commands.executeCommand(
      "setContext",
      "depotStudio.timeLapseOpen",
      true,
    );
    await v.commands.executeCommand("depotStudio.timeLapseView.focus");
    return result;
  }
  async select(rev: number, source?: v.TextEditor) {
    const file = this.file;
    if (!file || !Number.isSafeInteger(rev) || rev < 1 || rev > file.head)
      return;
    const sequence = ++this.sequence;
    const current = () => sequence === this.sequence;
    if (!source)
      source = v.window.visibleTextEditors.find(
        (e) => e.document.uri.toString() === file.shown?.toString(),
      );
    const [row] = await this.h.list(file.cwd, file.depot + "#" + rev, 1);
    if (!current()) return;
    if (Number(row?.rev) !== rev)
      throw new Error("Revision #" + rev + " is unavailable.");
    const result = await this.h.showAnnotated(
      file.cwd,
      file.depot,
      String(rev),
      source,
      current,
      true,
      /delete|purge/.test(row.action),
    );
    if (!result || !current()) return;
    file.shown = result.uri;
    file.row = row;
    this.render();
    return result;
  }
  async step(direction: number) {
    if (
      this.file?.row &&
      v.window.activeTextEditor?.document.uri.toString() ===
        this.file.shown?.toString()
    )
      return this.select(Number(this.file.row.rev) + direction);
    return this.h.annotate(undefined, direction);
  }
  close() {
    ++this.sequence;
    this.file = undefined;
    return v.commands.executeCommand(
      "setContext",
      "depotStudio.timeLapseOpen",
      false,
    );
  }
  private render() {
    if (!this.view || !this.file?.row) return;
    const { depot, head, row } = this.file;
    void this.view.webview.postMessage({
      file: path.posix.basename(depot),
      depot,
      head,
      rev: Number(row.rev),
      subject: firstLine(row.desc) || row.action,
      change: row.change,
      user: row.user,
      date: new Date(Number(row.time) * 1000).toLocaleDateString(),
      action: row.action,
    });
  }
  resolveWebviewView(view: v.WebviewView) {
    this.view = view;
    const resources = v.Uri.joinPath(this.s.state.extensionUri, "media");
    const web = view.webview;
    web.options = { enableScripts: true, localResourceRoots: [resources] };
    const css = web.asWebviewUri(v.Uri.joinPath(resources, "timeLapse.css"));
    const js = web.asWebviewUri(v.Uri.joinPath(resources, "timeLapse.js"));
    web.html = `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src ${web.cspSource}"><link rel="stylesheet" href="${css}"></head><body>
      <header><strong id="file"></strong><output for="revision" id="number"></output></header>
      <div class="controls"><button id="older" aria-label="Previous revision" title="Previous revision">‹</button><input id="revision" type="range" aria-label="File revision" min="1" max="1" value="1" step="1" disabled><button id="newer" aria-label="Next revision" title="Next revision">›</button></div>
      <div id="details" role="status"><button id="change" title="Open changelist" disabled></button><div id="metadata"></div></div><script src="${js}"></script></body></html>`;
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
    });
    web.onDidReceiveMessage(async (message) => {
      try {
        if (message?.type === "ready") this.render();
        else if (message?.type === "select") await this.select(message.rev);
        else if (message?.type === "review" && this.file?.row)
          await v.commands.executeCommand(
            "depotStudio.review",
            this.file.cwd,
            this.file.row.change,
            "submitted",
          );
      } catch (e) {
        this.render();
        this.s.report(e);
      }
    });
  }
}
