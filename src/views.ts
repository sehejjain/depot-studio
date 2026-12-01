import * as v from "vscode";
import * as path from "node:path";
import { Session, command, firstLine, revisionUri } from "./session";
import { reviewData } from "./review";

export class Item extends v.TreeItem {
  constructor(
    label: string,
    readonly kind: string,
    readonly value = "",
    expand = false,
    icon = "circle-outline",
    desc = "",
  ) {
    super(
      label,
      expand
        ? v.TreeItemCollapsibleState.Collapsed
        : v.TreeItemCollapsibleState.None,
    );
    this.iconPath = new v.ThemeIcon(icon);
    this.description = desc;
    this.contextValue = kind;
  }
}
const item = (
  label: string,
  kind: string,
  value: string,
  icon: string,
  desc = "",
) => new Item(label, kind, value, true, icon, desc);
const note = (s: string) => new Item(s, "note", "", false, "info");
const catalogs: Record<string, [string, string, string, string]> = {
  clients: ["clients", "client", "client", "device-desktop"],
  streams: ["streams", "Stream", "stream", "git-branch"],
  branches: ["branches", "branch", "branch", "git-pull-request"],
  labels: ["labels", "label", "label", "tag"],
  jobs: ["jobs", "Job", "job", "issues"],
};
export class Views implements v.TreeDataProvider<Item> {
  readonly event = new v.EventEmitter<Item | undefined>();
  readonly onDidChangeTreeData = this.event.event;
  private limits = new Map<string, number>();
  constructor(
    private s: Session,
    private view: "changes" | "workspace",
  ) {}
  get allOwners() {
    return this.s.state.workspaceState.get("allCatalogOwners", false);
  }
  async pickOwners() {
    const selected = await v.window.showQuickPick(
      [
        { label: "Only mine", description: this.s.info.userName, all: false },
        { label: "All owners", all: true },
      ],
      {
        title: "Workspaces and branch mappings",
        placeHolder: "Choose which owners to show",
      },
    );
    if (selected) {
      await this.s.state.workspaceState.update(
        "allCatalogOwners",
        selected.all,
      );
      this.clear();
    }
  }
  getTreeItem(n: Item) {
    return n;
  }
  more(key: string) {
    this.limits.set(key, (this.limits.get(key) ?? 100) + 100);
    this.event.fire(undefined);
  }
  clear() {
    this.limits.clear();
    this.event.fire(undefined);
  }
  async getChildren(parent?: Item): Promise<Item[]> {
    if (!this.s.cwd) return [];
    try {
      return await this.children(parent);
    } catch (e) {
      this.s.output.appendLine(String(e));
      return [note(String(e instanceof Error ? e.message : e))];
    }
  }
  private async children(p?: Item): Promise<Item[]> {
    const { cwd, info } = this.s;
    if (!p) {
      if (this.view === "changes") {
        const submitted = item("Submitted", "submitted", "", "history");
        submitted.id = "submitted";
        submitted.collapsibleState = v.TreeItemCollapsibleState.Expanded;
        return [item("Shelved", "shelved", "", "archive"), submitted];
      }
      return [
        item(
          info.clientName,
          "client",
          info.clientName,
          "device-desktop",
          info.clientStream || info.userName,
        ),
        item(
          "Mapped files",
          "mapped",
          "//" + info.clientName,
          "folder-library",
          "Includes unsynced",
        ),
        item("Depots", "depots", "", "database"),
        item(
          "Client workspaces",
          "clients",
          "",
          "server",
          this.allOwners ? "All owners" : info.userName,
        ),
        item("Streams", "streams", "", "git-branch"),
        item(
          "Branch mappings",
          "branches",
          "",
          "git-pull-request",
          this.allOwners ? "All owners" : info.userName,
        ),
        item("Labels", "labels", "", "tag"),
        item("Jobs", "jobs", "", "issues"),
      ];
    }
    const key = p.kind + "|" + p.value;
    const limit = this.limits.get(key) ?? 100;
    const page = (rows: Item[]) => {
      if (rows.length <= limit)
        return rows.length ? rows : [note("No entries")];
      const next = new Item("Show 100 more…", "more", "", false, "ellipsis");
      next.command = command("more", "Load more", this.view, key);
      return [...rows.slice(0, limit), next];
    };
    if (p.kind === "shelved" || p.kind === "submitted") {
      const args = ["changes", "-l", "-s", p.kind, "-m", String(limit + 1)];
      if (p.kind === "submitted") args.push("//" + info.clientName + "/...");
      const changes = await this.s.query(cwd, args);
      const entries = changes.map((c) => {
        const n = new Item(
          firstLine(c.desc) || "Changelist " + c.change,
          "change-" + p.kind,
          c.change,
          true,
          p.kind === "shelved" ? "archive" : "git-commit",
          "CL " + c.change + " · " + c.user,
        );
        n.tooltip = c.desc;
        return n;
      });
      return page(entries);
    }
    if (p.kind === "change-submitted" || p.kind === "change-shelved") {
      const mode = p.kind === "change-shelved" ? "shelved" : "submitted";
      const { details, files } = await reviewData(this.s, cwd, p.value, mode);
      if (!files.length) return [note("No file changes")];
      return page(
        files.map((file) => {
          const n = new Item(
            path.posix.basename(file.depotFile),
            "file-" + mode,
            file.depotFile,
            false,
            "file",
            path.posix.dirname(file.depotFile),
          );
          n.resourceUri = v.Uri.from({
            scheme: "p4-change-file",
            path: file.depotFile.slice(1),
            query: file.action,
          });
          n.iconPath = v.ThemeIcon.File;
          n.tooltip = file.action + " · " + file.depotFile;
          n.command = command(
            "changeFileDiff",
            "Open file diff",
            cwd,
            p.value,
            mode,
            file,
            details.client,
          );
          return n;
        }),
      );
    }
    if (p.kind === "depots")
      return (await this.s.query(cwd, ["depots"])).map((d) =>
        item(d.name, "dir", "//" + d.name, "database", d.type),
      );
    if (p.kind === "dir" || p.kind === "mapped") {
      const spec = p.value + "/*";
      const mapped = p.kind === "mapped";
      const [dirs, files] = await Promise.all([
        this.s.query(cwd, ["dirs", ...(mapped ? ["-C"] : []), spec]),
        this.s.query(
          cwd,
          mapped
            ? [
                "fstat",
                "-Rc",
                "-m",
                String(limit + 1),
                "-T",
                "depotFile,clientFile,headRev,haveRev,headAction,action",
                spec,
              ]
            : ["files", "-e", "-m", String(limit + 1), spec],
        ),
      ]);
      const folders = dirs
        .filter((d) => d.dir)
        .map((d) => item(path.posix.basename(d.dir), p.kind, d.dir, "folder"));
      const leaves = files
        .filter((f) => f.depotFile && !/delete|purge/.test(f.headAction ?? ""))
        .map((f) => {
          const rev = f.headRev || f.rev;
          const status = mapped
            ? !f.haveRev
              ? "Not synced"
              : f.haveRev !== rev
                ? "Update available"
                : "Synced"
            : "";
          const n = new Item(
            path.posix.basename(f.depotFile),
            "depotFile",
            f.depotFile,
            false,
            "file",
            [status, "#" + rev].filter(Boolean).join(" · "),
          );
          n.tooltip = f.depotFile;
          n.command = {
            command: "vscode.open",
            title: "Open depot revision",
            arguments: [revisionUri(cwd, f.depotFile, "#" + rev)],
          };
          return n;
        });
      return [
        ...folders,
        ...(leaves.length
          ? page(leaves)
          : folders.length
            ? []
            : [note("No files")]),
      ];
    }
    if (catalogs[p.kind]) {
      const [cmd, field, type, icon] = catalogs[p.kind];
      return page(
        (
          await this.s.query(cwd, [
            cmd,
            ...(!this.allOwners && (cmd === "clients" || cmd === "branches")
              ? ["-u", info.userName]
              : []),
            "-m",
            String(limit + 1),
          ])
        )
          .filter((r) => r[field])
          .map((r) => {
            const n = item(
              r[field],
              type,
              r[field],
              icon,
              r.Stream && type === "client"
                ? r.Stream
                : r.Type || r.Owner || r.User || "",
            );
            n.tooltip = r.Description || r.desc || r.Root;
            return n;
          }),
      );
    }
    if (["client", "stream", "branch", "label", "job"].includes(p.kind)) {
      const [spec] = await this.s.query(cwd, [p.kind, "-o", p.value]);
      return Object.entries(spec ?? {})
        .filter(([key]) => !/^digest/i.test(key))
        .map(([key, value]) => {
          const n = new Item(
            key,
            "field",
            value,
            false,
            /^(View|Paths|Remapped|Ignored)/.test(key)
              ? "list-tree"
              : "symbol-property",
            firstLine(value),
          );
          n.tooltip = value;
          n.command = command("detail", "Show field", key, value);
          return n;
        });
    }
    return [];
  }
}

export async function searchChanges(s: Session) {
  const cwd = await s.directory();
  if (!cwd) return;
  const options = [
    "Submitted in this client view",
    "Submitted by user",
    "Submitted under depot path",
    "My pending changelists",
    "All visible shelves",
    "Open change number",
  ];
  const which = await v.window.showQuickPick(options, {
    title: "Find changelists",
  });
  if (!which) return;
  if (which === options[5]) {
    const id = await v.window.showInputBox({
      title: which,
      validateInput: (t) =>
        /^\d+$/.test(t) ? undefined : "Enter a changelist number.",
    });
    if (id)
      await v.commands.executeCommand(
        "depotStudio.review",
        cwd,
        id,
        "submitted",
      );
    return;
  }
  const mode =
    which === options[3]
      ? "pending"
      : which === options[4]
        ? "shelved"
        : "submitted";
  const args = ["changes", "-l", "-s", mode];
  let scope = "";
  if (which === options[1] || which === options[2]) {
    const input = await v.window.showInputBox({
      title: which,
      prompt:
        which === options[1]
          ? "Perforce username"
          : "Depot filespec, for example //depot/main/...",
      validateInput: (t) =>
        which === options[2]
          ? !t.startsWith("//")
            ? "Start with //"
            : undefined
          : !t || t.startsWith("-")
            ? "Enter a username"
            : undefined,
    });
    if (!input) return;
    if (which === options[1]) args.push("-u", input);
    else scope = input;
  } else if (which === options[0]) scope = "//" + s.info.clientName + "/...";
  else if (which === options[3])
    args.push("-u", s.info.userName, "-c", s.info.clientName);
  let limit = 100;
  for (;;) {
    const rows = await s.query(cwd, [
      ...args,
      "-m",
      String(limit + 1),
      ...(scope ? [scope] : []),
    ]);
    const choices = rows.slice(0, limit).map((r) => ({
      label: "CL " + r.change + "  " + firstLine(r.desc),
      description: r.user + " · " + r.client,
      detail: r.desc,
      id: r.change,
    }));
    if (rows.length > limit)
      choices.push({
        label: "Load older changes…",
        description: "",
        detail: "",
        id: "",
      });
    const selected = await v.window.showQuickPick(choices, {
      title: which,
      matchOnDescription: true,
      matchOnDetail: true,
      placeHolder: "Filter by number, author or description",
    });
    if (!selected) return;
    if (selected.id) {
      await v.commands.executeCommand(
        "depotStudio.review",
        cwd,
        selected.id,
        mode,
      );
      return;
    }
    limit += 100;
  }
}
