import * as v from "vscode";
import * as path from "node:path";
import { History } from "./history";
import { localSpec, type Row } from "./p4";
import { review } from "./review";
import {
  Session,
  command,
  firstLine,
  revisionData,
  revisionUri,
} from "./session";

type FileTarget = { cwd: string; spec: string; label: string };
type FilePage = FileTarget & {
  depot?: string;
  items?: v.TreeItem[];
  cursor?: string;
  loading?: Promise<void>;
  controller?: AbortController;
};
const pageSize = 50;

function targetFor(uri?: v.Uri): FileTarget | undefined {
  if (uri?.scheme === "file" && v.workspace.getWorkspaceFolder(uri)) {
    return {
      cwd: path.dirname(uri.fsPath),
      spec: localSpec(uri.fsPath),
      label: v.workspace.asRelativePath(uri),
    };
  }
  if (uri?.scheme === "p4-revision" || uri?.scheme === "p4-annotate") {
    try {
      const { cwd, depot } = revisionData(uri);
      return { cwd, spec: depot, label: path.posix.basename(depot) };
    } catch {
      return undefined;
    }
  }
}

function revisionItem(cwd: string, row: Row) {
  const item = new v.TreeItem("rev " + row.rev + " · #" + row.change);
  item.id = row.depotFile + "#" + row.rev;
  item.description = [firstLine(row.desc), row.user, row.action]
    .filter(Boolean)
    .join(" · ");
  item.iconPath = new v.ThemeIcon("git-commit");
  item.contextValue = "fileHistoryRevision";
  const metadata = [
    row.user,
    row.action,
    new Date(Number(row.time) * 1000).toLocaleString(),
  ].join(" · ");
  item.tooltip = metadata + "\n\n" + row.desc.trim();
  item.accessibilityInformation = {
    label: item.label + ", " + metadata + ", " + firstLine(row.desc),
  };
  item.command = command(
    "revisionDiff",
    "Compare with previous revision",
    cwd,
    row,
  );
  return item;
}

export class FileHistory
  implements v.TreeDataProvider<v.TreeItem>, v.Disposable
{
  private readonly changed = new v.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: v.TreeView<v.TreeItem>;
  private readonly subscriptions: v.Disposable[];
  private page?: FilePage;

  constructor(
    private readonly session: Session,
    private readonly history: History,
  ) {
    this.view = v.window.createTreeView("p4Workbench.fileHistory", {
      treeDataProvider: this,
    });
    const connection = () =>
      JSON.stringify([
        session.cwd,
        session.info.serverAddress,
        session.info.clientName,
        session.info.userName,
      ]);
    let lastConnection = connection();
    this.subscriptions = [
      this.changed,
      this.view,
      v.window.onDidChangeActiveTextEditor((editor) => {
        const target = targetFor(editor?.document.uri);
        if (target) this.select(target);
      }),
      session.changed.event(() => {
        const next = connection();
        const previous = lastConnection === next ? this.page : undefined;
        lastConnection = next;
        this.select(
          targetFor(v.window.activeTextEditor?.document.uri) ?? previous,
          true,
        );
      }),
    ];
    this.select(targetFor(v.window.activeTextEditor?.document.uri));
  }

  private select(target?: FileTarget, refresh = false) {
    const previous = this.page;
    if (
      !refresh &&
      target &&
      previous?.cwd === target.cwd &&
      (previous.spec === target.spec || previous.depot === target.spec)
    )
      return;
    previous?.controller?.abort();
    this.page = target && {
      cwd: target.cwd,
      spec: target.spec,
      label: target.label,
    };
    this.view.description = target?.label;
    this.view.message = target
      ? undefined
      : "Open a Perforce file to see its revisions.";
    this.changed.fire();
  }

  async open(uri = v.window.activeTextEditor?.document.uri) {
    const target = targetFor(uri);
    if (!target && !this.page)
      throw new Error("Select a workspace file to open its history.");
    if (!(await this.session.directory())) return;
    if (target) this.select(target);
    await v.commands.executeCommand("p4Workbench.fileHistory.focus");
    await this.getChildren();
  }

  openDepot(cwd: string, depot: string) {
    return this.open(revisionUri(cwd, depot, ""));
  }

  getTreeItem(item: v.TreeItem) {
    return item;
  }

  async getChildren(parent?: v.TreeItem): Promise<v.TreeItem[]> {
    const page = this.page;
    if (parent || !page || !this.session.cwd) return [];
    if (!page.items) await this.load(page);
    if (this.page !== page) return this.getChildren();
    const items = page.items ?? [];
    if (!page.cursor) return items;
    const more = new v.TreeItem("Load older revisions");
    more.iconPath = new v.ThemeIcon("chevron-down");
    more.command = command("moreFileHistory", "Load older revisions");
    return [...items, more];
  }

  async more() {
    const page = this.page;
    if (!page?.cursor) return;
    await this.load(page);
    if (page === this.page) this.changed.fire();
  }

  private load(page: FilePage) {
    if (page.loading) return page.loading;
    const controller = new AbortController();
    page.controller = controller;
    const spec =
      (page.depot ?? page.spec) + (page.cursor ? "#" + page.cursor : "");
    page.loading = this.history
      .list(page.cwd, spec, pageSize + 1, controller.signal)
      .then((rows) => {
        if (page !== this.page) return;
        page.depot = rows[0]?.depotFile ?? page.depot;
        page.cursor = rows[pageSize]?.rev;
        page.items = [
          ...(page.items ?? []),
          ...rows.slice(0, pageSize).map((r) => revisionItem(page.cwd, r)),
        ];
        this.view.message = page.items.length
          ? undefined
          : "No submitted revisions for this file.";
      })
      .catch((error) => {
        if (page !== this.page) return;
        this.view.message =
          "Could not load file history. " +
          (error instanceof Error ? error.message : String(error));
        this.session.output.appendLine(this.view.message);
        page.items ??= [];
      })
      .finally(() => {
        page.loading = undefined;
      });
    return page.loading;
  }

  details(item: v.TreeItem) {
    if (!this.page?.items?.includes(item)) return;
    const [cwd, row] = item.command!.arguments!;
    return review(this.session, cwd, row.change, "submitted");
  }

  async compareWorking(item: v.TreeItem) {
    const page = this.page;
    if (!page?.items?.includes(item))
      throw new Error("Select a revision in the current File History.");
    const generation = this.session.generation;
    const [cwd, row] = item.command!.arguments! as [string, Row];
    const mapping = (await this.session.query(cwd, ["where", page.spec])).at(
      -1,
    );
    if (
      mapping?.depotFile !== row.depotFile ||
      mapping.unmap !== undefined ||
      !path.isAbsolute(mapping.path || "")
    )
      throw new Error(
        "This revision has no mapped working copy in the current client.",
      );

    const working = v.Uri.file(mapping.path);
    const dirty = v.workspace.textDocuments.some(
      (doc) => doc.isDirty && doc.uri.toString() === working.toString(),
    );
    if (!dirty) {
      try {
        const info = await v.workspace.fs.stat(working);
        if (info.type & v.FileType.Directory)
          throw new Error("The working copy is a directory: " + working.fsPath);
      } catch (error) {
        if (error instanceof v.FileSystemError && error.code === "FileNotFound")
          throw new Error("The working copy is missing: " + working.fsPath);
        throw error;
      }
    }
    if (this.page !== page || this.session.generation !== generation)
      throw new Error("File History changed. Select the revision again.");
    return v.commands.executeCommand(
      "vscode.diff",
      revisionUri(cwd, row.depotFile, "#" + row.rev),
      working,
      path.basename(working.fsPath) + " · rev " + row.rev + " ↔ working",
    );
  }

  dispose() {
    this.page?.controller?.abort();
    this.page = undefined;
    this.subscriptions.forEach((item) => item.dispose());
  }
}
