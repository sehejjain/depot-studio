import * as v from "vscode";
import * as path from "node:path";
import { Session, command, firstLine, revisionUri } from "./session";
import { reviewData } from "./review";
import type { Row } from "./p4";
import {
  reviewedIntegration,
  type ReviewedIntegration,
} from "./stageIntegration";

export class Item extends v.TreeItem {
  incoming?: Pick<
    ReviewedIntegration,
    | "cwd"
    | "generation"
    | "source"
    | "target"
    | "endFromRev"
    | "action"
    | "branch"
    | "reverse"
  >;
  integration?: ReviewedIntegration;
  shelf?: { connectionId: number; change: string; depot?: string };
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
function changeItem(c: Row, shelved: boolean) {
  const n = item(
    ["#" + c.change, firstLine(c.desc)].filter(Boolean).join(" · "),
    shelved ? "change-shelved" : "change-submitted",
    c.change,
    shelved ? "archive" : "git-commit",
    c.user,
  );
  n.tooltip = c.desc;
  return n;
}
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
  private branchBacklog?: { key: string; records: Row[] };
  constructor(
    private s: Session,
    private view: "changes" | "workspace",
  ) {}
  get allOwners() {
    return this.s.state.workspaceState.get("allCatalogOwners", false);
  }
  async pickOwners() {
    const selected = await this.s.pages.pick(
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
    this.branchBacklog = undefined;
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
      const connectionId = this.s.connectionId;
      const changes = await this.s.query(cwd, args);
      return page(
        changes.map((c) => {
          const shelved = p.kind === "shelved";
          const node = changeItem(c, shelved);
          if (shelved) node.shelf = { connectionId, change: c.change };
          return node;
        }),
      );
    }
    if (p.kind === "branchForward" || p.kind === "branchReverse") {
      const direction = p.kind === "branchReverse" ? "Reverse" : "Forward";
      return [
        item(
          "Outstanding changelists",
          "branchChanges" + direction,
          p.value,
          "git-commit",
          "Source",
        ),
        item(
          "Preview integration",
          "branchPreview" + direction,
          p.value,
          "diff",
          info.clientName,
        ),
      ];
    }
    if (/^branch(Changes|Preview)(Forward|Reverse)$/.test(p.kind)) {
      const reverse = p.kind.endsWith("Reverse");
      const generation = this.s.generation;
      const branch = ["-b", p.value, ...(reverse ? ["-r"] : [])];
      if (p.kind.startsWith("branchChanges")) {
        // interchanges has no server-side limit. Retain one backlog for paging.
        const cached =
          limit > 100 && this.branchBacklog?.key === key
            ? this.branchBacklog.records
            : undefined;
        const records =
          cached ??
          (
            await this.s.query(cwd, ["interchanges", "-l", ...branch], {
              includeWarnings: true,
            })
          ).filter((r) => r.change || r.data);
        if (generation !== this.s.generation) return [];
        if (records.length > limit) this.branchBacklog = { key, records };
        const changes = records.slice(0, limit + 1);
        return changes.length
          ? page(
              changes.map((r) =>
                r.change ? changeItem(r, false) : note(r.data.trim()),
              ),
            )
          : [note("No outstanding changelists")];
      }
      const records = await this.s.query(
        cwd,
        ["integrate", "-n", "-m", String(limit + 1), ...branch],
        { includeWarnings: true },
      );
      if (generation !== this.s.generation) return [];
      const entries = records.flatMap((r) => {
        if (r.data) return [note(r.data.trim())];
        if (!r.depotFile || !r.fromFile || !r.endFromRev) return [];
        const node = new Item(
          path.posix.basename(r.depotFile),
          "integrationFile",
          r.depotFile,
          false,
          "git-pull-request",
          r.action + " · " + path.posix.dirname(r.depotFile),
        );
        node.tooltip = [
          r.action,
          "Source: " + r.fromFile + "#" + r.endFromRev,
          "Target: " + r.depotFile,
        ].join("\n");
        node.integration = reviewedIntegration(
          cwd,
          generation,
          p.value,
          reverse,
          r,
        );
        if (!node.integration) node.contextValue = "integrationPreviewOnly";
        node.incoming = node.integration ?? {
          cwd,
          generation,
          branch: p.value,
          reverse,
          source: r.fromFile,
          target: r.depotFile,
          endFromRev: r.endFromRev,
          action: r.action,
        };
        node.command = /delete/.test(r.action)
          ? command(
              "compareIntegration",
              "Inspect incoming deletion",
              node.incoming,
            )
          : {
              command: "vscode.open",
              title: "Open source revision",
              arguments: [revisionUri(cwd, r.fromFile, "#" + r.endFromRev)],
            };
        return [node];
      });
      return entries.length ? page(entries) : [note("No files to integrate")];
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
          if (p.shelf) n.shelf = { ...p.shelf, depot: file.depotFile };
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
      const fields = Object.entries(spec ?? {})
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
      if (p.kind !== "branch") return fields;
      const mappings = fields
        .filter((f) => /^View\d+$/.test(String(f.label)))
        .map((f) => f.value);
      // Show a single plain mapping inline. Perforce evaluates the full view, including exclusions.
      const pair =
        mappings.length === 1 && /^(\/\/\S+)\s+(\/\/\S+)$/.exec(mappings[0]);
      const forward = item(
        "Forward",
        "branchForward",
        p.value,
        "arrow-right",
        pair ? pair[1] + " → " + pair[2] : "Left to right",
      );
      const reverse = item(
        "Reverse",
        "branchReverse",
        p.value,
        "arrow-left",
        pair ? pair[2] + " → " + pair[1] : "Right to left",
      );
      forward.tooltip = ["Integrate left to right", ...mappings].join("\n");
      reverse.tooltip = ["Integrate right to left", ...mappings].join("\n");
      return [forward, reverse, ...fields];
    }
    return [];
  }
}

export { searchChanges } from "./changeSearch";
