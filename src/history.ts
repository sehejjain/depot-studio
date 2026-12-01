import * as v from "vscode";
import * as path from "node:path";
import { lineMap } from "./lineMap";
import { stat } from "node:fs/promises";
import {
  indexed,
  localSpec,
  revisionFields,
  revisionPair,
  type Row,
} from "./p4";
import {
  Session,
  revisionUri,
  revisionData,
  firstLine,
  command,
} from "./session";

export class History
  implements v.TextDocumentContentProvider, v.TimelineProvider
{
  readonly snapshots = new v.EventEmitter<v.Uri>();
  readonly onDidChange = this.snapshots.event;
  readonly events = new v.EventEmitter<v.Uri | v.Uri[] | undefined>();
  readonly onDidChangeTimeline = this.events.event;
  private readonly marks = v.window.createTextEditorDecorationType({
    before: {
      color: new v.ThemeColor("editorCodeLens.foreground"),
      margin: "0 1em 0 0",
      backgroundColor: new v.ThemeColor("editor.lineHighlightBackground"),
    },
  });
  private readonly inlineMark = v.window.createTextEditorDecorationType({
    after: {
      color: new v.ThemeColor("editorCodeLens.foreground"),
      margin: "0 0 0 3ch",
    },
  });
  private readonly focused = new Set<string>();
  private readonly attribution = new Map<string, Array<Row | undefined>>();
  private readonly workingCopies = new Map<string, Row[]>();
  constructor(private readonly s: Session) {}
  dispose() {
    this.snapshots.dispose();
    this.events.dispose();
    this.marks.dispose();
    this.inlineMark.dispose();
    this.attribution.clear();
    this.workingCopies.clear();
  }

  refresh() {
    for (const key of this.workingCopies.keys()) {
      void this.loadWorking(v.Uri.parse(key)).catch((e) =>
        this.s.output.appendLine(String(e)),
      );
    }
    this.events.fire(undefined);
    for (const doc of v.workspace.textDocuments)
      if (
        doc.uri.scheme === "p4-revision" &&
        revisionData(doc.uri).version.startsWith("@=")
      )
        this.snapshots.fire(doc.uri);
  }

  async provideTextDocumentContent(uri: v.Uri, token: v.CancellationToken) {
    const { cwd, depot, version } = revisionData(uri);
    if (!version) return "";
    const cancel = new AbortController();
    const sub = token.onCancellationRequested(() => cancel.abort());
    try {
      const [file] = await this.s.query(cwd, ["files", depot + version], {
        signal: cancel.signal,
      });
      if (!file) throw new Error("The requested file revision is unavailable.");
      if (!/^(text|unicode|utf\d+|symlink)/.test(file.type))
        throw new Error(
          "The selected revision is a binary file. Use a binary viewer for this file type.",
        );
      if (uri.scheme === "p4-annotate") {
        if (!/^#\d+$/.test(version))
          throw new Error("Choose a submitted revision to annotate.");
        return await this.s.raw(cwd, ["annotate", "-u", depot + version], {
          signal: cancel.signal,
        });
      }
      if (/delete|purge/.test(file.action)) return "";
      return await this.s.raw(cwd, ["print", "-q", depot + version], {
        signal: cancel.signal,
      });
    } finally {
      sub.dispose();
    }
  }

  async list(cwd: string, spec: string, count = 100, signal?: AbortSignal) {
    const [row] = await this.s.query(
      cwd,
      ["filelog", "-l", "-m", String(count), spec],
      { signal },
    );
    return row
      ? indexed(row, "rev", revisionFields).map(
          (r) => ({ ...r, depotFile: row.depotFile }) as Row,
        )
      : [];
  }

  async provideTimeline(
    uri: v.Uri,
    options: v.TimelineOptions,
    token: v.CancellationToken,
  ) {
    if (!this.s.cwd || token.isCancellationRequested) return;
    let cwd: string, depotSpec: string;
    if (uri.scheme === "file") {
      if (!v.workspace.getWorkspaceFolder(uri)) return;
      const file = await stat(uri.fsPath).catch(() => undefined);
      if (file?.isDirectory())
        return this.folderTimeline([uri], options, token);
      cwd = path.dirname(uri.fsPath);
      depotSpec = localSpec(uri.fsPath);
    } else if (uri.scheme === "p4-revision" || uri.scheme === "p4-annotate") {
      const revision = revisionData(uri);
      cwd = revision.cwd;
      depotSpec = revision.depot;
    } else return;
    const cancel = new AbortController();
    const sub = token.onCancellationRequested(() => cancel.abort());
    try {
      const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
      const spec =
        depotSpec + (options.cursor ? "#" + Number(options.cursor) : "");
      const rows = await this.list(cwd, spec, limit + 1, cancel.signal);
      return {
        items: rows.slice(0, limit).map((r) => {
          const item = new v.TimelineItem(
            firstLine(r.desc) || r.action,
            Number(r.time) * 1000,
          );
          item.id = r.depotFile + "#" + r.rev;
          item.description = "#" + r.rev + " · " + r.user + " · CL " + r.change;
          item.tooltip = r.desc;
          item.iconPath = new v.ThemeIcon("git-commit");
          if (!/delete|purge/.test(r.action))
            item.resourceUri = revisionUri(cwd, r.depotFile, "#" + r.rev);
          item.command = command(
            "revisionDiff",
            "Compare with previous revision",
            cwd,
            r,
          );
          item.contextValue = item.resourceUri
            ? "depotRevision"
            : "depotDeletion";
          return item;
        }),
        cursor: rows[limit]?.rev,
      };
    } catch (e) {
      if (!token.isCancellationRequested) this.s.output.appendLine(String(e));
      return;
    } finally {
      sub.dispose();
    }
  }

  async folderTimeline(
    folders: v.Uri[],
    options: v.TimelineOptions,
    token: v.CancellationToken,
  ) {
    if (!this.s.cwd || token.isCancellationRequested) return;
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const cursors: Record<string, string> = options.cursor
      ? JSON.parse(options.cursor)
      : {};
    const cancel = new AbortController(),
      sub = token.onCancellationRequested(() => cancel.abort());
    try {
      const groups = await Promise.all(
        folders
          .filter((u) => u.scheme === "file")
          .map(async (uri) => {
            const cwd = uri.fsPath,
              top = cursors[cwd];
            if (top === "0") return [];
            const scope =
              localSpec(cwd) +
              path.sep +
              "..." +
              (top ? "@1,@" + Number(top) : "");
            try {
              const rows = await this.s.query(
                cwd,
                [
                  "changes",
                  "-l",
                  "-s",
                  "submitted",
                  "-m",
                  String(limit + 1),
                  scope,
                ],
                { signal: cancel.signal },
              );
              return rows.filter((r) => r.change).map((r) => ({ cwd, r }));
            } catch (e) {
              if (!token.isCancellationRequested)
                this.s.output.appendLine(String(e));
              return [];
            }
          }),
      );
      const sorted = groups
        .flat()
        .sort(
          (a, b) =>
            Number(b.r.time) - Number(a.r.time) ||
            Number(b.r.change) - Number(a.r.change) ||
            a.cwd.localeCompare(b.cwd),
        );
      const shown = sorted.slice(0, limit);
      const items = shown.map(({ cwd, r }) => {
        const it = new v.TimelineItem(firstLine(r.desc), Number(r.time) * 1000);
        it.id = cwd + "@" + r.change;
        it.description = "CL " + r.change + " · " + r.user;
        it.tooltip = r.desc;
        it.iconPath = new v.ThemeIcon("git-commit");
        it.command = command(
          "review",
          "Review changelist",
          cwd,
          r.change,
          "submitted",
        );
        cursors[cwd] = String(Number(r.change) - 1);
        return it;
      });
      return {
        items,
        cursor: sorted.length > limit ? JSON.stringify(cursors) : undefined,
      };
    } finally {
      sub.dispose();
    }
  }

  async file(uri?: v.Uri) {
    uri ??= v.window.activeTextEditor?.document.uri;
    if (uri?.scheme === "p4-revision" || uri?.scheme === "p4-annotate") {
      const { cwd, depot, version } = revisionData(uri);
      return {
        cwd,
        depot,
        rev: version.startsWith("#") ? version.slice(1) : "",
      };
    }
    const local = await this.s.currentFile(uri);
    const cwd = await this.s.directoryFor(local);
    const [f] = await this.s.query(cwd, ["fstat", localSpec(local.fsPath)]);
    if (!f?.depotFile) throw new Error("This file has no depot history.");
    return { cwd, depot: f.depotFile, rev: f.haveRev || f.headRev };
  }

  async pick(cwd: string, depot: string, title: string) {
    // Page by revision so older history remains reachable on large files.
    let cursor = "";
    for (;;) {
      const rows = await this.list(cwd, depot + cursor, 101);
      if (!rows.length) throw new Error("No revisions are available.");
      const items = rows.slice(0, 100).map((r) => ({
        label: "#" + r.rev + "  " + firstLine(r.desc),
        description: "CL " + r.change + " · " + r.user,
        detail:
          new Date(Number(r.time) * 1000).toLocaleString() + " · " + r.action,
        row: r,
      }));
      const more = {
        label: "$(chevron-down) Older revisions…",
        description: "",
        detail: "",
        row: undefined as Row | undefined,
      };
      const item = await v.window.showQuickPick(
        rows.length > 100 ? [...items, more] : items,
        { title, matchOnDescription: true, matchOnDetail: true },
      );
      if (!item || item.row) return item?.row;
      cursor = "#" + rows[100].rev;
    }
  }
  async diff(cwd: string, r: Row) {
    const { before, after } = revisionPair(r, false, r.change);
    await v.commands.executeCommand(
      "vscode.diff",
      revisionUri(cwd, r.depotFile, before),
      revisionUri(cwd, r.depotFile, after),
      path.posix.basename(r.depotFile) + " · #" + r.rev + " · CL " + r.change,
    );
  }
  async compare(uri?: v.Uri) {
    const { cwd, depot } = await this.file(uri);
    const left = await this.pick(cwd, depot, "Choose the left revision");
    if (!left) return;
    const right = await this.pick(cwd, depot, "Choose the right revision");
    if (!right) return;
    const side = (r: Row) =>
      revisionUri(cwd, depot, /delete|purge/.test(r.action) ? "" : "#" + r.rev);
    await v.commands.executeCommand(
      "vscode.diff",
      side(left),
      side(right),
      path.posix.basename(depot) + " · #" + left.rev + " ↔ #" + right.rev,
    );
  }
  async working(which: "have" | "head", uri?: v.Uri) {
    const local = await this.s.currentFile(uri);
    const cwd = await this.s.directoryFor(local);
    const [f] = await this.s.query(cwd, ["fstat", localSpec(local.fsPath)]);
    if (!f) throw new Error("File is outside the client view.");
    const n = which === "have" ? f.haveRev : f.headRev;
    const empty =
      !Number(n) || (which === "head" && /delete|purge/.test(f.headAction));
    await v.commands.executeCommand(
      "vscode.diff",
      revisionUri(cwd, f.depotFile, empty ? "" : "#" + n),
      local,
      path.basename(local.fsPath) + " · " + which + " ↔ working",
    );
  }
  async rawAnnotation(uri?: v.Uri) {
    const { cwd, depot, rev } = await this.file(uri);
    if (!Number(rev))
      throw new Error("Select a submitted revision to annotate.");
    const source = revisionUri(cwd, depot, "#" + rev);
    const doc = await v.workspace.openTextDocument(
      source.with({ scheme: "p4-annotate", path: source.path + ".annotate" }),
    );
    await v.window.showTextDocument(doc, { preview: true });
    return doc.uri;
  }
  private async origins(cwd: string, depot: string, rev: string) {
    const [origins, log] = await Promise.all([
      this.s.query(cwd, ["annotate", "-I", "-c", "-u", depot + "#" + rev]),
      this.list(cwd, depot + "#" + rev, 100).catch(() => []),
    ]);
    const subjects = new Map(log.map((r) => [r.change, firstLine(r.desc)]));
    return origins
      .filter((r) => r.lower && r.data !== undefined)
      .map((r) => ({ ...r, subject: subjects.get(r.lower) ?? "" }) as Row);
  }
  async annotate(uri?: v.Uri, step = 0) {
    const f = await this.file(uri);
    let rev = f.rev;
    if (step) {
      rev = String(Number(rev) + step);
    }
    if (Number(rev) < 1) throw new Error("Already at the first revision.");
    if (!Number(rev))
      throw new Error("Select a submitted file revision to annotate.");
    const source = v.window.activeTextEditor;
    return this.showAnnotated(
      f.cwd,
      f.depot,
      rev,
      !uri || source?.document.uri.toString() === uri.toString()
        ? source
        : undefined,
    );
  }
  async showAnnotated(
    cwd: string,
    depot: string,
    rev: string,
    source?: v.TextEditor,
    current = () => true,
    preserveFocus = false,
    deleted = false,
  ) {
    const snapshot = revisionUri(cwd, depot, "#" + rev);
    const doc = await v.workspace.openTextDocument(snapshot);
    if (!current()) return;
    const rows = deleted ? [] : await this.origins(cwd, depot, rev);
    if (!current()) return;
    let selection: v.Range | undefined;
    if (source && source.document !== doc) {
      const line = source.selection.active.line;
      const mapping = lineMap(
        source.document.getText().split(/\r?\n/),
        doc.getText().split(/\r?\n/),
      );
      let target = mapping.indexOf(line);
      if (target < 0)
        target = mapping.findIndex((n) => n !== undefined && n > line);
      if (target < 0) target = Math.min(line, doc.lineCount - 1);
      selection = new v.Range(target, 0, target, 0);
    }
    this.focused.delete(snapshot.toString());
    this.attribution.set(snapshot.toString(), rows);
    const editor = await v.window.showTextDocument(doc, {
      preview: true,
      preserveFocus,
      viewColumn: source?.viewColumn,
      selection,
    });
    this.paint(editor);
    return { uri: snapshot, lines: rows.length };
  }
  async toggleWorking(uri?: v.Uri, focused = false) {
    const local = await this.s.currentFile(uri);
    const editor = await v.window.showTextDocument(local);
    const key = local.toString();
    if (this.workingCopies.has(key) && this.focused.has(key) === focused) {
      this.workingCopies.delete(key);
      this.focused.delete(key);
      this.attribution.delete(key);
      editor.setDecorations(this.marks, []);
      editor.setDecorations(this.inlineMark, []);
      return;
    }
    if (focused) this.focused.add(key);
    else this.focused.delete(key);
    if (!this.workingCopies.has(key)) await this.loadWorking(local);
    else this.paint(editor);
  }
  private async loadWorking(local: v.Uri) {
    const key = local.toString();
    const pending: Row[] = [];
    this.workingCopies.set(key, pending);
    try {
      const cwd = await this.s.directoryFor(local);
      const [file] = await this.s.query(cwd, [
        "fstat",
        "-T",
        "depotFile,haveRev,headType",
        localSpec(local.fsPath),
      ]);
      if (!Number(file?.haveRev))
        throw new Error(
          "Sync a submitted revision before annotating the working file.",
        );
      if (!/^(text|unicode|utf\d+)/.test(file.headType))
        throw new Error("Choose a text file to annotate.");
      const rows = await this.origins(cwd, file.depotFile, file.haveRev);
      if (this.workingCopies.get(key) !== pending) return;
      this.workingCopies.set(key, rows);
    } catch (e) {
      if (this.workingCopies.get(key) !== pending) return;
      this.workingCopies.delete(key);
      this.focused.delete(key);
      this.attribution.delete(key);
      for (const editor of v.window.visibleTextEditors)
        if (editor.document.uri.toString() === key) {
          editor.setDecorations(this.marks, []);
          editor.setDecorations(this.inlineMark, []);
        }
      throw e;
    }
    for (const editor of v.window.visibleTextEditors)
      if (editor.document.uri.toString() === key) this.paint(editor);
  }
  selection(editor: v.TextEditor) {
    const key = editor.document.uri.toString();
    if (!this.focused.has(key)) return;
    const index = editor.selection.active.line;
    const rows = this.attribution.get(key);
    if (!rows || index >= rows.length) {
      editor.setDecorations(this.inlineMark, []);
      return;
    }
    const row = rows[index];
    const line = editor.document.lineAt(index);
    editor.setDecorations(this.inlineMark, [
      {
        range: line.range,
        renderOptions: {
          after: {
            contentText: row
              ? [row.subject, row.user, "CL " + row.lower]
                  .filter(Boolean)
                  .join(" · ")
              : "Working copy",
          },
        },
      },
    ]);
  }
  paint(editor: v.TextEditor) {
    const key = editor.document.uri.toString();
    const base = this.workingCopies.get(key);
    if (base) {
      const working = Array.from(
        { length: editor.document.lineCount },
        (_, i) => editor.document.lineAt(i).text,
      );
      const map = lineMap(
        base.map((r) => r.data.replace(/\r?\n$/, "")),
        working,
      );
      if (working.at(-1) === "") map.pop();
      this.attribution.set(
        key,
        Array.from(map, (i) => (i === undefined ? undefined : base[i])),
      );
    }
    const rows = this.attribution.get(editor.document.uri.toString());
    if (!rows) return;
    if (this.focused.has(key)) {
      editor.setDecorations(this.marks, []);
      this.selection(editor);
      return;
    }
    editor.setDecorations(this.inlineMark, []);
    editor.setDecorations(
      this.marks,
      rows.slice(0, editor.document.lineCount).map((row, i) => {
        const start =
          i === 0 ||
          row?.lower !== rows[i - 1]?.lower ||
          row?.user !== rows[i - 1]?.user;
        const label = row
          ? "CL " + row.lower + "  " + row.user
          : "Working copy";
        return {
          range: new v.Range(i, 0, i, 0),
          renderOptions: {
            before: {
              contentText: start
                ? label.length > 18
                  ? label.slice(0, 17) + "…"
                  : label
                : " ",
              width: "19ch",
              color: row
                ? new v.ThemeColor("editorCodeLens.foreground")
                : new v.ThemeColor("gitDecoration.modifiedResourceForeground"),
            },
          },
        };
      }),
    );
  }
  provideHover(doc: v.TextDocument, pos: v.Position) {
    const rows = this.attribution.get(doc.uri.toString());
    if (!rows || pos.line >= rows.length) return;
    const row = rows[pos.line];
    if (!row)
      return new v.Hover("Working copy · This line has no submitted origin.");
    const cwd =
      doc.uri.scheme === "file"
        ? path.dirname(doc.uri.fsPath)
        : revisionData(doc.uri).cwd;
    const card = new v.MarkdownString();
    card.isTrusted = { enabledCommands: ["depotStudio.review"] };
    card
      .appendMarkdown("**")
      .appendText(row.subject || "Changelist " + row.lower)
      .appendMarkdown("**\n\n")
      .appendText(row.user + "  ·  " + row.time)
      .appendMarkdown("\n\n");
    if (row.depotFile0) card.appendText(row.depotFile0).appendMarkdown("\n\n");
    const args = encodeURIComponent(
      JSON.stringify([cwd, row.lower, "submitted"]),
    );
    card.appendMarkdown(
      "[Open changelist " +
        row.lower +
        "](command:depotStudio.review?" +
        args +
        ")",
    );
    return new v.Hover(card, doc.lineAt(pos.line).range);
  }
  forget(doc: v.TextDocument) {
    this.focused.delete(doc.uri.toString());
    this.attribution.delete(doc.uri.toString());
    this.workingCopies.delete(doc.uri.toString());
  }
  async origin() {
    const e = v.window.activeTextEditor;
    const r =
      e &&
      this.attribution.get(e.document.uri.toString())?.[
        e.selection.active.line
      ];
    if (!e || !r)
      throw new Error("Select an attributed line in an annotated revision.");
    const cwd =
      e.document.uri.scheme === "file"
        ? await this.s.directoryFor(e.document.uri)
        : revisionData(e.document.uri).cwd;
    await v.commands.executeCommand(
      "depotStudio.review",
      cwd,
      r.lower,
      "submitted",
    );
  }
}
