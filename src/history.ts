import * as v from "vscode";
import * as path from "node:path";
import { lineMap } from "./lineMap";
import { RevisionReads } from "./revisionReads";
import { selectedOrigins, workingOriginRows } from "./lineContext";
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

type OriginBlock = { id?: string; start: number; end: number };
type OriginLayout = {
  source: Array<Row | undefined>;
  version: number;
  lines: OriginBlock[];
  byChange: Map<string, OriginBlock[]>;
  width: string;
};

type LineSpan = { start: number; end: number };

function originRevision(row: Row) {
  if (!row.originDepot) return "";
  return row.originDepot + (row.originRev ? "#" + row.originRev : "");
}

type OriginAnchor = {
  uri: v.Uri | string;
  lineNumber: number;
  version?: number;
  change?: string;
  annotation?: number;
};
function originIdentity(info?: Row) {
  return (
    info &&
    JSON.stringify([
      info.serverAddress,
      info.serverID,
      info.serverRoot,
      info.userName,
      info.clientName,
      info.clientRoot,
      info.clientStream,
    ])
  );
}

function originArgument(
  doc: v.TextDocument,
  line: number,
  row: Row,
  annotation?: number,
) {
  return {
    uri: doc.uri.toString(),
    lineNumber: line + 1,
    annotation,
    version: doc.version,
    change: row.lower,
  };
}

function originDepot(row: Row) {
  // -I returns an integration chain. The deepest matching changelist owns this line.
  let depot = "";
  for (let i = 0; row["depotFile" + i]; i++)
    if (row["lower" + i] === row.lower) depot = row["depotFile" + i];
  return depot;
}

function visibleOriginSpans(editor: v.TextEditor, lineCount: number) {
  // Keep a small gutter buffer when scrolling. Folded editors can expose
  // several disjoint ranges, and their buffers can overlap.
  const padding = 20;
  const spans: LineSpan[] = [];
  for (const range of [...editor.visibleRanges].sort(
    (a, b) => a.start.line - b.start.line,
  )) {
    const start = Math.max(0, range.start.line - padding);
    const end = Math.min(lineCount - 1, range.end.line + padding);
    if (start > end) continue;
    const last = spans.at(-1);
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else spans.push({ start, end });
  }
  return spans;
}

function originMark(
  layout: OriginLayout,
  line: number,
  selectedLine: number,
  id?: string,
) {
  const block = layout.lines[line];
  const selected = id !== undefined && block.id === id;
  const label = block.id ? "#" + block.id : "Local";
  const color = selected
    ? "editor.foreground"
    : block.id
      ? "descriptionForeground"
      : "gitDecoration.modifiedResourceForeground";
  return {
    range: new v.Range(line, 0, line, 0),
    renderOptions: {
      before: {
        contentText:
          (selected ? "▎" : " ") +
          (block.start === line || selectedLine === line ? label : " "),
        width: layout.width,
        fontWeight: selected ? "bold" : "normal",
        color: new v.ThemeColor(color),
        backgroundColor: selected
          ? new v.ThemeColor("editor.wordHighlightBackground")
          : undefined,
      },
    },
  };
}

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
    },
  });
  readonly inspectEvent = new v.EventEmitter<void>();
  private readonly layouts = new Map<string, OriginLayout>();
  private readonly painted = new WeakMap<
    v.TextEditor,
    { layout: OriginLayout; selectedLine: number; spans: LineSpan[] }
  >();
  private inspecting = false;
  private inspectedBlock?: OriginBlock;
  private inspectedRevision?: string;

  originItems(): v.TreeItem[] {
    const editor = v.window.activeTextEditor;
    if (!editor) return [];
    const uri = editor.document.uri;
    const key = uri.toString();
    const line = editor.selection.active.line;
    const layout = this.layouts.get(key);
    const block = layout?.lines[line];
    if (!layout || !block) return [];
    const row = this.attribution.get(key)?.[line];
    if (!row)
      return [
        new v.TreeItem("Working copy"),
        new v.TreeItem("This line has no submitted origin."),
      ];

    const subject = new v.TreeItem(row.subject || "#" + row.lower);
    subject.iconPath = new v.ThemeIcon("git-commit");
    subject.tooltip = "Open #" + row.lower;
    const cwd =
      uri.scheme === "file" ? path.dirname(uri.fsPath) : revisionData(uri).cwd;
    subject.command = command(
      "review",
      "Open changelist",
      cwd,
      row.lower,
      "submitted",
    );

    const author = new v.TreeItem(row.user);
    author.description = ["#" + row.lower, row.time?.split(" ")[0]]
      .filter(Boolean)
      .join(" · ");
    author.iconPath = new v.ThemeIcon("person");

    const blocks = layout.byChange.get(row.lower)!;
    const location = new v.TreeItem(
      block.start === block.end
        ? "Line " + (block.start + 1)
        : "Lines " + (block.start + 1) + "–" + (block.end + 1),
    );
    location.description =
      "Block " + (blocks.indexOf(block) + 1) + " of " + blocks.length;
    location.iconPath = new v.ThemeIcon("list-selection");
    if (blocks.length > 1) {
      location.command = command(
        "nextOriginBlock",
        "Next block from this changelist",
      );
      location.tooltip = "Go to the next block from #" + row.lower;
    }
    const reveal = new v.TreeItem(
      "Reveal #" + row.lower + " in Perforce Changelists",
    );
    reveal.description = originRevision(row);
    reveal.tooltip = reveal.description;
    reveal.iconPath = new v.ThemeIcon("list-tree");
    reveal.command = command(
      "revealOrigin",
      "Reveal changelist",
      originArgument(
        editor.document,
        line,
        row,
        this.annotationScopes.get(key)?.id,
      ),
    );
    return [subject, author, location, reveal];
  }

  nextBlock() {
    const editor = v.window.activeTextEditor;
    if (!editor) return;
    const key = editor.document.uri.toString();
    const layout = this.layouts.get(key);
    const current = layout?.lines[editor.selection.active.line];
    if (!current?.id || !layout) return;
    const blocks = layout.byChange.get(current.id)!;
    const target = blocks[(blocks.indexOf(current) + 1) % blocks.length];
    editor.selection = new v.Selection(target.start, 0, target.start, 0);
    editor.revealRange(editor.selection);
  }

  activeEditor(editor?: v.TextEditor) {
    const key = editor?.document.uri.toString();
    const layout = key ? this.layouts.get(key) : undefined;
    const inspecting = !!layout;
    const block = editor && layout?.lines[editor.selection.active.line];
    const row =
      key &&
      editor &&
      this.attribution.get(key)?.[editor.selection.active.line];
    const revision = row ? originRevision(row) : undefined;
    if (
      this.inspecting === inspecting &&
      this.inspectedBlock === block &&
      this.inspectedRevision === revision
    )
      return;
    this.inspectedRevision = revision;
    if (this.inspecting !== inspecting) {
      this.inspecting = inspecting;
      void v.commands.executeCommand(
        "setContext",
        "p4Workbench.inspecting",
        inspecting,
      );
    }
    this.inspectedBlock = block;
    this.inspectEvent.fire();
  }
  private readonly inlineMark = v.window.createTextEditorDecorationType({
    after: {
      color: new v.ThemeColor("editorCodeLens.foreground"),
      margin: "0 0 0 3ch",
    },
  });
  private readonly focused = new Set<string>();
  private readonly attribution = new Map<string, Array<Row | undefined>>();
  private readonly annotationScopes = new Map<
    string,
    { id: number; generation: number; identity?: string }
  >();
  private nextAnnotation = 0;
  private snapshotRequests = new Map<string, symbol>();
  private readonly workingCopies = new Map<string, { rows?: Row[] }>();
  private readonly revisionReads: RevisionReads;
  constructor(private readonly s: Session) {
    this.revisionReads = new RevisionReads(s);
  }
  dispose() {
    this.revisionReads.dispose();
    this.snapshots.dispose();
    this.events.dispose();
    this.marks.dispose();
    this.inspectEvent.dispose();
    this.inlineMark.dispose();
    this.attribution.clear();
    this.annotationScopes.clear();
    this.snapshotRequests.clear();
    this.workingCopies.clear();
    this.layouts.clear();
  }

  refresh() {
    this.revisionReads.refresh();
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
    const generation = this.s.generation,
      stamp = this.revisionReads.stamp(version);
    const signal = AbortSignal.any([cancel.signal, this.revisionReads.signal]);
    const sub = token.onCancellationRequested(() => cancel.abort());
    if (token.isCancellationRequested) cancel.abort();
    try {
      const result =
        uri.scheme === "p4-revision"
          ? await this.revisionReads.read(cwd, depot, version, signal)
          : undefined;
      if (typeof result === "string") return result;
      const file =
        result ??
        (
          await this.s.query(cwd, ["files", depot + version], {
            signal,
          })
        )[0];
      if (!file) throw new Error("The requested file revision is unavailable.");
      if (uri.scheme === "p4-revision" && /delete|purge/.test(file.action))
        return "";
      if (!/^(text|unicode|utf\d+|symlink)/.test(file.type))
        throw new Error(
          "The selected revision is a binary file. Use a binary viewer for this file type.",
        );
      if (uri.scheme === "p4-annotate") {
        if (!/^#\d+$/.test(version))
          throw new Error("Choose a submitted revision to annotate.");
        return await this.s.raw(cwd, ["annotate", "-u", depot + version], {
          signal,
        });
      }
      const text = await this.s.raw(cwd, ["print", "-q", depot + version], {
        signal,
        rejectEmptyDiagnostic: true,
      });
      if (
        this.s.generation !== generation ||
        this.revisionReads.stamp(version) !== stamp
      )
        throw new Error(
          "The revision changed. Reopen it to read the current contents.",
        );
      return text;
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
          item.description =
            "rev " + r.rev + " · " + r.user + " · #" + r.change;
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
        it.description = "#" + r.change + " · " + r.user;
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
        label: "rev " + r.rev + "  " + firstLine(r.desc),
        description: "#" + r.change + " · " + r.user,
        detail:
          new Date(Number(r.time) * 1000).toLocaleString() + " · " + r.action,
        row: r,
      }));
      const more = {
        label: "Older revisions…",
        description: "",
        detail: "",
        row: undefined as Row | undefined,
      };
      const item = await this.s.pages.pick(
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
      path.posix.basename(r.depotFile) + " · rev " + r.rev + " · #" + r.change,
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
  private async annotationRows(
    cwd: string,
    depot: string,
    rev: string,
    signal?: AbortSignal,
  ) {
    const rows = await this.s.query(
      cwd,
      ["annotate", "-I", "-c", "-u", depot + "#" + rev],
      { signal },
    );
    return rows.filter((row) => row.lower && row.data !== undefined);
  }

  async lineContext(editor: v.TextEditor, signal?: AbortSignal) {
    const doc = editor.document,
      uri = doc.uri,
      version = doc.version;
    const generation = this.s.generation;
    const selections = [...editor.selections];
    const working = uri.scheme === "file";
    if (!this.s.cwd)
      throw new Error("Connect a Perforce workspace before pinning a review.");
    if (
      !working &&
      uri.scheme !== "p4-revision" &&
      uri.scheme !== "p4-annotate"
    )
      throw new Error("Select a working file or submitted Perforce revision.");
    const snapshot = working ? undefined : revisionData(uri);
    if (snapshot && !/^#[1-9]\d*$/.test(snapshot.version))
      throw new Error(
        "Select a submitted Perforce revision to pin line origins.",
      );
    const cwd = snapshot?.cwd ?? (await this.s.directoryFor(uri));
    const checkScope = async () => {
      const [info] = await this.s.query(cwd, ["info"], { signal });
      if (
        this.s.generation !== generation ||
        !info ||
        ["userName", "clientName", "clientRoot", "serverAddress"].some(
          (k) => info[k] !== this.s.info[k],
        )
      )
        throw new Error(
          "The file belongs to a different Perforce connection. Reconnect and pin it again.",
        );
    };
    await checkScope();
    const workingFile = async () =>
      (
        await this.s.query(
          cwd,
          ["fstat", "-T", "depotFile,haveRev", localSpec(uri.fsPath)],
          { signal },
        )
      )[0];
    const have = working ? await workingFile() : undefined;
    const depot = snapshot?.depot ?? have?.depotFile;
    const rev = snapshot?.version.slice(1) ?? have?.haveRev;
    if (!depot || !rev || !/^[1-9]\d*$/.test(rev))
      throw new Error(
        "Sync a submitted file revision before pinning its line origins.",
      );
    const [meta] = await this.s.query(cwd, ["files", depot + "#" + rev], {
      signal,
    });
    if (
      meta?.depotFile !== depot ||
      meta.rev !== rev ||
      !/^[1-9]\d*$/.test(meta.change) ||
      !/^(text|unicode|utf\d+)/.test(meta.type) ||
      /delete|purge/.test(meta.action)
    )
      throw new Error("Select a submitted text revision with file contents.");
    const base = await this.annotationRows(cwd, depot, rev, signal);
    const lastHave = working ? await workingFile() : undefined;
    await checkScope();
    if (
      doc.isClosed ||
      doc.version !== version ||
      have?.haveRev !== lastHave?.haveRev ||
      have?.depotFile !== lastHave?.depotFile
    )
      throw new Error(
        "The file changed while reading its origin. Pin the selection again.",
      );
    const headerLines = uri.scheme === "p4-annotate" ? 1 : 0;
    if (!working) {
      // An open virtual document can outlive its P4 connection.
      const contentLines =
        doc.lineCount -
        Number(doc.lineAt(doc.lineCount - 1).text === "") -
        headerLines;
      if (
        contentLines !== base.length ||
        base.some((row, i) => {
          const text = row.data.replace(/\r?\n$/, "");
          const visible = doc.lineAt(i + headerLines).text;
          return headerLines ? !visible.endsWith(" " + text) : visible !== text;
        })
      )
        throw new Error(
          "Reopen this revision in the current Perforce connection before pinning.",
        );
    }
    const rows = working ? workingOriginRows(doc, base) : base;
    return {
      kind: "lineOrigins" as const,
      view: working ? ("working" as const) : ("snapshot" as const),
      depotFile: depot,
      snapshotRevision: Number(rev),
      snapshotChange: meta.change,
      ...selectedOrigins(selections, rows, headerLines),
    };
  }

  private async origins(cwd: string, depot: string, rev: string) {
    const [origins, log, [info]] = await Promise.all([
      this.annotationRows(cwd, depot, rev),
      this.list(cwd, depot + "#" + rev, 100).catch(() => []),
      this.s.query(cwd, ["info"]),
    ]);
    const targetRevisions = new Map(log.map((r) => [r.change, r]));
    const revisions = new Map<string, string>(),
      missing = new Set<string>();
    for (const row of origins) {
      row.originDepot = originDepot(row);
      const known = targetRevisions.get(row.lower);
      row.subject = known ? firstLine(known.desc) : "";
      if (known && row.originDepot === depot) row.originRev = known.rev;
      else if (
        row.originDepot.startsWith("//") &&
        !/[@#*\r\n\0]|\.\.\./.test(row.originDepot) &&
        /^[1-9]\d*$/.test(row.lower)
      )
        missing.add(row.originDepot + "@=" + row.lower);
    }
    const specs = [...missing];
    for (let start = 0; start < specs.length; start += 256) {
      const rows = await this.s
        .query(cwd, ["-x", "-", "files"], {
          input: specs.slice(start, start + 256).join("\n") + "\n",
        })
        .catch(() => []);
      for (const row of rows)
        if (/^[1-9]\d*$/.test(row.rev))
          revisions.set(row.depotFile + "@=" + row.change, row.rev);
    }
    for (const row of origins)
      row.originRev ||= revisions.get(row.originDepot + "@=" + row.lower) ?? "";
    return { rows: origins, identity: originIdentity(info) };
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
    focused = false,
  ) {
    const generation = this.s.generation;
    const snapshot = revisionUri(cwd, depot, "#" + rev);
    const key = snapshot.toString(),
      ticket = Symbol();
    this.snapshotRequests.set(key, ticket);
    const live = () =>
      this.snapshotRequests.get(key) === ticket &&
      current() &&
      this.s.generation === generation;
    try {
      const doc = await v.workspace.openTextDocument(snapshot);
      if (!live()) return;
      const { rows, identity } = deleted
        ? { rows: [], identity: undefined }
        : await this.origins(cwd, depot, rev);
      if (!live()) return;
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
      if (focused) this.focused.add(snapshot.toString());
      else this.focused.delete(snapshot.toString());
      this.attribution.set(snapshot.toString(), rows);
      this.annotationScopes.set(key, {
        id: ++this.nextAnnotation,
        identity,
        generation,
      });
      const editor = await v.window.showTextDocument(doc, {
        preview: true,
        preserveFocus,
        viewColumn: source?.viewColumn,
        selection,
      });
      for (const visible of v.window.visibleTextEditors)
        if (visible.document === editor.document) this.paint(visible);
      return { uri: snapshot, lines: rows.length };
    } finally {
      if (this.snapshotRequests.get(key) === ticket)
        this.snapshotRequests.delete(key);
    }
  }
  private showTarget(uri: v.Uri) {
    const active = v.window.activeTextEditor;
    if (active?.document.uri.toString() === uri.toString())
      return Promise.resolve(active);
    const groups = v.window.tabGroups;
    const group = [groups.activeTabGroup, ...groups.all].find((g) =>
      g.tabs.some(
        (t) =>
          t.input instanceof v.TabInputText &&
          t.input.uri.toString() === uri.toString(),
      ),
    );
    return v.window.showTextDocument(uri, {
      preview: false,
      viewColumn: group?.viewColumn,
    });
  }

  async annotateMode(
    uri = v.window.activeTextEditor?.document.uri,
    focused = false,
  ) {
    if (!uri || uri.scheme === "file")
      return this.toggleWorking(uri, focused, false);
    if (uri.scheme !== "p4-revision")
      throw new Error(
        "Choose a working file or a submitted file revision to annotate.",
      );
    const { cwd, depot, version } = revisionData(uri);
    if (!version.startsWith("#"))
      throw new Error("Choose a submitted file revision to annotate.");
    const editor = await this.showTarget(uri);
    return this.showAnnotated(
      cwd,
      depot,
      version.slice(1),
      editor,
      () => true,
      false,
      false,
      focused,
    );
  }

  async toggleWorking(uri?: v.Uri, focused = false, toggle = true) {
    const local = await this.s.currentFile(uri);
    await this.showTarget(local);
    const key = local.toString();
    if (
      toggle &&
      this.workingCopies.has(key) &&
      this.focused.has(key) === focused
    ) {
      this.clearWorking(key);
      return;
    }
    if (focused) this.focused.add(key);
    else this.focused.delete(key);
    if (!this.workingCopies.get(key)?.rows) await this.loadWorking(local);
    else
      for (const editor of v.window.visibleTextEditors)
        if (editor.document.uri.toString() === key) this.paint(editor);
  }

  hideAnnotations(uri = v.window.activeTextEditor?.document.uri) {
    if (uri) this.clearWorking(uri.toString());
  }

  private clearWorking(key: string) {
    this.workingCopies.delete(key);
    this.annotationScopes.delete(key);
    this.snapshotRequests.delete(key);
    this.focused.delete(key);
    this.attribution.delete(key);
    this.layouts.delete(key);
    for (const editor of v.window.visibleTextEditors) {
      if (editor.document.uri.toString() !== key) continue;
      this.painted.delete(editor);
      editor.setDecorations(this.marks, []);
      editor.setDecorations(this.inlineMark, []);
    }
    this.activeEditor(v.window.activeTextEditor);
  }
  private async loadWorking(local: v.Uri) {
    const key = local.toString();
    const generation = this.s.generation;
    const pending = { rows: this.workingCopies.get(key)?.rows };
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
      const { rows, identity } = await this.origins(
        cwd,
        file.depotFile,
        file.haveRev,
      );
      if (
        this.workingCopies.get(key) !== pending ||
        this.s.generation !== generation
      )
        return;
      pending.rows = rows;
      this.annotationScopes.set(key, {
        id: ++this.nextAnnotation,
        identity,
        generation,
      });
    } catch (e) {
      if (this.workingCopies.get(key) !== pending) return;
      this.clearWorking(key);
      throw e;
    }
    for (const editor of v.window.visibleTextEditors)
      if (editor.document.uri.toString() === key) this.paint(editor);
  }
  paintVisibleOrigins(editor: v.TextEditor) {
    const key = editor.document.uri.toString();
    const layout = this.layouts.get(key);
    if (!layout || this.focused.has(key)) return;
    const selectedLine = editor.selection.active.line;
    const id = layout.lines[selectedLine]?.id;
    const spans = visibleOriginSpans(editor, layout.lines.length);
    const previous = this.painted.get(editor);
    if (
      previous?.layout === layout &&
      previous.selectedLine === selectedLine &&
      previous.spans.length === spans.length &&
      spans.every(
        (span, i) =>
          previous.spans[i].start === span.start &&
          previous.spans[i].end === span.end,
      )
    )
      return;
    const marks: v.DecorationOptions[] = [];
    for (const span of spans)
      for (let line = span.start; line <= span.end; line++)
        marks.push(originMark(layout, line, selectedLine, id));
    editor.setDecorations(this.marks, marks);
    this.painted.set(editor, { layout, selectedLine, spans });
  }
  selection(editor: v.TextEditor) {
    const key = editor.document.uri.toString();
    if (editor === v.window.activeTextEditor) this.activeEditor(editor);
    if (!this.focused.has(key)) {
      this.paintVisibleOrigins(editor);
      return;
    }
    const index = editor.selection.active.line;
    const rows = this.attribution.get(key);
    if (!rows || index >= rows.length) {
      editor.setDecorations(this.inlineMark, []);
      editor.setDecorations(this.marks, []);
      return;
    }
    const row = rows[index];
    const layout = this.layouts.get(key);
    if (layout?.lines[index])
      editor.setDecorations(this.marks, [
        originMark(layout, index, index, row?.lower),
      ]);
    const line = editor.document.lineAt(index);
    editor.setDecorations(this.inlineMark, [
      {
        range: line.range,
        renderOptions: {
          after: {
            contentText: row
              ? [row.user, originRevision(row), row.subject]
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
    const document = editor.document;
    const working = this.workingCopies.get(key);
    const source = working ? working.rows : this.attribution.get(key);
    if (!source) return;
    const layout = this.layouts.get(key);
    if (layout?.source !== source || layout.version !== document.version) {
      let rows = source;
      if (working?.rows) {
        rows = workingOriginRows(document, working.rows);
        this.attribution.set(key, rows);
      }
      const lines: OriginBlock[] = [];
      const byChange = new Map<string, OriginBlock[]>();
      let width = "Local".length;
      for (let i = 0; i < Math.min(rows.length, document.lineCount); i++) {
        const id = rows[i]?.lower;
        let block = lines.at(-1);
        if (!block || block.id !== id) {
          block = { id, start: i, end: i };
          if (id) {
            const group = byChange.get(id);
            if (group) group.push(block);
            else byChange.set(id, [block]);
            width = Math.max(width, id.length + 1);
          }
        }
        block.end = i;
        lines.push(block);
      }
      this.layouts.set(key, {
        source,
        version: document.version,
        lines,
        byChange,
        width: width + 1 + "ch",
      });
    }
    if (this.focused.has(key)) {
      if (this.painted.delete(editor)) editor.setDecorations(this.marks, []);
    } else if (!this.painted.has(editor)) {
      editor.setDecorations(this.inlineMark, []);
    }
    this.selection(editor);
  }

  provideHover(doc: v.TextDocument, pos: v.Position) {
    const rows = this.attribution.get(doc.uri.toString());
    if (!rows || pos.line >= rows.length) return;
    const row = rows[pos.line];
    if (!row)
      return new v.Hover("Working copy · This line has no submitted origin.");
    const card = new v.MarkdownString();
    card.isTrusted = {
      enabledCommands: ["p4Workbench.revealOrigin", "p4Workbench.origin"],
    };
    card
      .appendMarkdown("**")
      .appendText(row.subject || "#" + row.lower)
      .appendMarkdown("**\n\n")
      .appendText(row.user + "  ·  " + row.time)
      .appendMarkdown("\n\n");
    if (originRevision(row))
      card.appendText(originRevision(row)).appendMarkdown("\n\n");
    const revealArgs = encodeURIComponent(
      JSON.stringify([
        originArgument(
          doc,
          pos.line,
          row,
          this.annotationScopes.get(doc.uri.toString())?.id,
        ),
      ]),
    );
    const anchorArgs = revealArgs.replaceAll("(", "%28").replaceAll(")", "%29");
    card.appendMarkdown(
      "[Reveal #" +
        row.lower +
        " in Perforce Changelists](command:p4Workbench.revealOrigin?" +
        anchorArgs +
        ")  ·  ",
    );
    card.appendMarkdown(
      "[Review #" +
        row.lower +
        "](command:p4Workbench.origin?" +
        anchorArgs +
        ")",
    );
    return new v.Hover(card, doc.lineAt(pos.line).range);
  }
  forget(doc: v.TextDocument) {
    this.annotationScopes.delete(doc.uri.toString());
    this.snapshotRequests.delete(doc.uri.toString());
    this.layouts.delete(doc.uri.toString());
    this.focused.delete(doc.uri.toString());
    this.attribution.delete(doc.uri.toString());
    this.workingCopies.delete(doc.uri.toString());
  }
  async originTarget(arg?: v.Uri | OriginAnchor) {
    const active = v.window.activeTextEditor;
    const anchor = arg && !(arg instanceof v.Uri) ? arg : undefined;
    const uri =
      arg instanceof v.Uri ? arg : (anchor?.uri ?? active?.document.uri);
    if (
      !uri ||
      (anchor && (!anchor.uri || !Number.isInteger(anchor.lineNumber)))
    )
      return;
    const key = uri.toString();
    const doc = v.workspace.textDocuments.find((d) => d.uri.toString() === key);
    const scope = this.annotationScopes.get(key);
    if (
      !doc ||
      !scope?.identity ||
      scope.generation !== this.s.generation ||
      (anchor?.annotation !== undefined && scope.id !== anchor.annotation) ||
      this.layouts.get(key)?.version !== doc.version ||
      (anchor?.version !== undefined && anchor.version !== doc.version)
    )
      return;
    const editor =
      active?.document === doc
        ? active
        : v.window.visibleTextEditors.find((e) => e.document === doc);
    const line = anchor ? anchor.lineNumber - 1 : editor?.selection.active.line;
    if (line === undefined || !Number.isInteger(line) || line < 0) return;
    const row = this.attribution.get(key)?.[line];
    if (
      !row ||
      !/^[1-9]\d*$/.test(row.lower) ||
      (anchor?.change !== undefined && anchor.change !== row.lower)
    )
      return;
    const cwd =
      doc.uri.scheme === "file"
        ? path.dirname(doc.uri.fsPath)
        : revisionData(doc.uri).cwd;
    const version = doc.version;
    const [info] = await this.s.query(cwd, ["info"]);
    if (
      this.annotationScopes.get(key) !== scope ||
      this.s.generation !== scope.generation ||
      originIdentity(info) !== scope.identity ||
      doc.isClosed ||
      version !== doc.version
    )
      return;
    return { cwd, change: row.lower };
  }
  async origin(arg?: v.Uri | OriginAnchor) {
    const target = await this.originTarget(arg);
    if (!target)
      throw new Error("Select a submitted line in a current annotation.");
    return v.commands.executeCommand(
      "p4Workbench.review",
      target.cwd,
      target.change,
      "submitted",
    );
  }
}
