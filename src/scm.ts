import * as v from "vscode";
import * as path from "node:path";
import { Session, command, revisionUri, firstLine } from "./session";
import { fileFields, indexed, localSpec, type Row } from "./p4";
import { fileAction, syncLabel } from "./fileStatus";
import type { Actions } from "./actions";
import type { OpenedResource } from "./moveFiles";

type ShelfTarget = { connectionId: number; change: string; depot?: string };
type ShelvedResource = v.SourceControlResourceState & { p4Shelf: ShelfTarget };

function changelistLabel(row: Row, hasShelf: boolean) {
  return ["#" + row.change, hasShelf && "Shelf", firstLine(row.desc)]
    .filter(Boolean)
    .join(" · ");
}

export function openScmDiff(
  original: v.Uri,
  working: v.Uri,
  title: string,
  preserveFocus = false,
) {
  // The SCM tree sends true for preview clicks, and false for a double-click or Enter.
  if (!preserveFocus)
    return v.commands.executeCommand("vscode.diff", original, working, title);
}

export class Scm implements v.FileDecorationProvider {
  private files = new Map<string, v.FileDecoration>();
  private readonly decorations = new v.EventEmitter<v.Uri[] | undefined>();
  readonly onDidChangeFileDecorations = this.decorations.event;
  provideFileDecoration(uri: v.Uri) {
    if (uri.scheme === "p4-change-file") {
      const a = fileAction(uri.query);
      if (a)
        return new v.FileDecoration(
          a.badge,
          uri.query,
          new v.ThemeColor("gitDecoration." + a.color + "ResourceForeground"),
        );
    }
    return this.files.get(uri.toString());
  }
  private control?: v.SourceControl;
  private groups = new Map<string, v.SourceControlResourceGroup>();
  private identity = "";
  private connectionId = -1;
  private sequence = 0;
  private running?: Promise<void>;
  private descriptions?: {
    seq: number;
    generation: number;
    result: Promise<Row[] | undefined>;
  };
  private disposed = false;
  private snapshots = new Map<
    string,
    {
      signature: string;
      decorations: Map<string, v.FileDecoration>;
    }
  >();
  private drafts = new Map<string, string>();
  private submitting = new Set<v.SourceControl>();
  constructor(private s: Session) {}
  changeId(group: v.SourceControlResourceGroup) {
    for (const [id, current] of this.groups) if (current === group) return id;
    throw new Error(
      "This changelist is no longer in the active workspace. Refresh Source Control.",
    );
  }
  shelfTarget(
    resource: v.SourceControlResourceGroup | v.SourceControlResourceState,
  ): ShelfTarget {
    if (resource && "resourceStates" in resource) {
      const change = this.changeId(resource);
      if (
        this.connectionId === this.s.connectionId &&
        (resource.contextValue === "p4OwnedShelf" ||
          resource.contextValue === "p4Shelf")
      )
        return { change, connectionId: this.connectionId };
    } else {
      const target = (resource as Partial<ShelvedResource>)?.p4Shelf;
      if (
        target?.depot &&
        target.connectionId === this.s.connectionId &&
        this.groups
          .get(target.change)
          ?.resourceStates.some(
            (row) =>
              (row as Partial<ShelvedResource>).p4Shelf?.depot === target.depot,
          )
      )
        return { ...target };
    }
    throw new Error("Select a shelf in the active Perforce workspace.");
  }
  async submitDefault(actions: Actions, source?: v.SourceControl) {
    const control = this.control;
    if (
      !control ||
      (source && source !== control) ||
      this.submitting.has(control)
    )
      return;
    const draft = control.inputBox.value;
    if (!draft.trim()) {
      void v.window.showInformationMessage(
        "Enter a description for the default changelist in Source Control.",
      );
      return;
    }
    this.submitting.add(control);
    try {
      const ok = await actions.change("submit", "default", draft);
      if (ok && control === this.control && control.inputBox.value === draft) {
        control.inputBox.value = "";
        control.inputBox.visible = Boolean(
          this.groups.get("default")?.resourceStates.length,
        );
      }
    } finally {
      this.submitting.delete(control);
    }
  }
  refresh(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    this.sequence++;
    this.running ??= Promise.resolve().then(async () => {
      try {
        while (!this.disposed) {
          const seq = this.sequence;
          try {
            await this.readGroups(seq);
          } catch (error) {
            if (seq === this.sequence) throw error;
          }
          if (seq === this.sequence) break;
        }
      } finally {
        this.running = undefined;
      }
    });
    return this.running;
  }
  private pendingChanges(cwd: string, client: string) {
    return this.s.query(cwd, ["changes", "-l", "-s", "pending", "-c", client]);
  }
  refreshDescriptions(): Promise<Row[] | undefined> {
    const { cwd, info, connectionId, generation } = this.s;
    if (!cwd || this.disposed) return Promise.resolve(undefined);
    const seq = this.sequence;
    const active = this.descriptions;
    if (
      !this.running &&
      active?.seq === seq &&
      active.generation === generation
    )
      return active.result;
    // A full scan may already have read its labels when the external edit occurs.
    // Wait for that scan (or its superseded label read), then take a fresh snapshot.
    const wait = this.running ?? active?.result;
    if (wait) {
      const retry = () =>
        generation === this.s.generation && connectionId === this.s.connectionId
          ? this.refreshDescriptions()
          : undefined;
      return wait.then(retry, retry);
    }
    if (!this.control || connectionId !== this.connectionId)
      return Promise.resolve(undefined);
    const result = this.pendingChanges(cwd, info.clientName)
      .then((pending) => {
        // Starting a full refresh or disposing the provider advances the sequence.
        if (
          seq !== this.sequence ||
          connectionId !== this.s.connectionId ||
          generation !== this.s.generation
        )
          return;
        const rows = pending.filter(
          (row) =>
            row.client === info.clientName &&
            row.change &&
            row.desc !== undefined,
        );
        for (const row of rows) {
          const group = this.groups.get(row.change);
          if (!group || row.change === "default") continue;
          // Shelf actions and file rows belong to the most recent full refresh.
          const hasShelf =
            group.contextValue === "p4Shelf" ||
            group.contextValue === "p4OwnedShelf";
          const label = changelistLabel(row, hasShelf);
          if (label !== group.label) group.label = label;
        }
        return rows;
      })
      .finally(() => {
        this.descriptions = undefined;
      });
    this.descriptions = { seq, generation, result };
    return result;
  }
  private async readGroups(seq: number) {
    const { cwd, info, connectionId } = this.s;
    if (!cwd) return;
    if (this.connectionId !== connectionId) {
      if (this.control)
        this.drafts.set(this.identity, this.control.inputBox.value);
      this.control?.dispose();
      this.files.clear();
      this.decorations.fire(undefined);
      this.groups.clear();
      this.snapshots.clear();
      this.identity = this.s.connectionKey;
      this.connectionId = connectionId;
      this.control = v.scm.createSourceControl(
        "p4Workbench",
        "Perforce · " + info.clientName,
        v.Uri.file(info.clientRoot),
      );
      this.control.inputBox.placeholder =
        "Default changelist description ({0} to submit)";
      this.control.inputBox.value = this.drafts.get(this.identity) ?? "";
      this.control.acceptInputCommand = command(
        "submitDefault",
        "Submit default changelist",
        this.control,
      );

      this.control.quickDiffProvider = {
        provideOriginalResource: async (uri) => {
          if (uri.scheme !== "file" || !v.workspace.getWorkspaceFolder(uri))
            return;
          const dir = path.dirname(uri.fsPath);
          const [f] = await this.s
            .query(dir, [
              "fstat",
              "-T",
              "depotFile,haveRev",
              localSpec(uri.fsPath),
            ])
            .catch(() => []);
          return f?.haveRev
            ? revisionUri(dir, f.depotFile, "#" + f.haveRev)
            : undefined;
        },
      };
    }
    const [rows, pending] = await Promise.all([
      this.s.query(cwd, [
        "fstat",
        "-Ro",
        "-T",
        "depotFile,clientFile,change,action,haveRev,headRev,headAction",
        "//" + info.clientName + "/...",
      ]),
      this.pendingChanges(cwd, info.clientName),
    ]);
    if (
      seq !== this.sequence ||
      connectionId !== this.s.connectionId ||
      !this.control
    )
      return;
    const shelfIds = pending
      .filter((c) => c.shelved !== undefined)
      .map((c) => c.change);
    const shelves = shelfIds.length
      ? await this.s
          .query(cwd, ["-x", "-", "describe", "-s", "-S"], {
            input: shelfIds.join("\n") + "\n",
          })
          .catch((e) => {
            this.s.output.appendLine("Could not read shelved files: " + e);
            return [];
          })
      : [];
    if (
      seq !== this.sequence ||
      connectionId !== this.s.connectionId ||
      !this.control
    )
      return;
    const shelfByChange = new Map(
      shelves.map((shelf) => [shelf.change, shelf]),
    );
    const labels = new Map<string, string>([["default", "Default changelist"]]);
    const shelfChanges = new Set(shelfIds);
    for (const c of pending) {
      if (c.change)
        labels.set(c.change, changelistLabel(c, shelfChanges.has(c.change)));
    }
    const openedByChange = new Map<string, Row[]>();
    let openedCount = 0;
    for (const row of rows) {
      if (!row.clientFile || !row.action) continue;
      const id = row.change || "default";
      if (!labels.has(id)) labels.set(id, "#" + id);
      let group = openedByChange.get(id);
      if (!group) {
        group = [];
        openedByChange.set(id, group);
      }
      group.push(row);
      openedCount++;
    }
    for (const [id, group] of this.groups) {
      if (labels.has(id)) continue;
      group.dispose();
      this.groups.delete(id);
      this.snapshots.delete(id);
    }
    const ascending =
      v.workspace
        .getConfiguration("p4Workbench", v.Uri.file(cwd))
        .get("changelistOrder") === "ascending";
    const ordered = [...labels.keys()]
      .filter((id) => id !== "default")
      .sort((a, b) =>
        ascending ? Number(a) - Number(b) : Number(b) - Number(a),
      );
    ordered.unshift("default");
    // VS Code appends new groups. Keep the ordered prefix; recreate the suffix at its new position.
    const existing = [...this.groups.keys()];
    let prefix = 0;
    while (prefix < existing.length && ordered[prefix] === existing[prefix])
      prefix++;
    for (const id of existing.slice(prefix)) {
      this.groups.get(id)!.dispose();
      this.groups.delete(id);
      this.snapshots.delete(id);
    }
    const filesByUri = new Map<string, v.FileDecoration>();
    for (const id of ordered) {
      const label = labels.get(id)!;
      let group = this.groups.get(id);
      if (!group) {
        group = this.control.createResourceGroup("cl-" + id, label);
        group.hideWhenEmpty = id === "default";
        this.groups.set(id, group);
      }
      if (group.label !== label) group.label = label;
      const shelf = shelfByChange.get(id);
      const context =
        shelf &&
        shelf.user === info.userName &&
        shelf.client === info.clientName
          ? "p4OwnedShelf"
          : shelfChanges.has(id)
            ? "p4Shelf"
            : undefined;
      if (group.contextValue !== context) group.contextValue = context;
      const opened = openedByChange.get(id) ?? [];
      const signature = JSON.stringify([opened, shelf]);
      let snapshot = this.snapshots.get(id);
      if (snapshot?.signature !== signature) {
        const result = this.resources(cwd, connectionId, opened, shelf);
        group.resourceStates = result.states;
        snapshot = { signature, decorations: result.decorations };
        this.snapshots.set(id, snapshot);
      }
      for (const [uri, decoration] of snapshot.decorations)
        filesByUri.set(uri, decoration);
    }
    const changed = [
      ...new Set([...this.files.keys(), ...filesByUri.keys()]),
    ].filter((k) => this.files.get(k)?.tooltip !== filesByUri.get(k)?.tooltip);
    this.files = filesByUri;
    if (changed.length)
      this.decorations.fire(changed.map((k) => v.Uri.parse(k)));
    this.control.count = openedCount;
    const hasDefault = openedByChange.has("default");
    this.control.inputBox.visible = hasDefault || !!this.control.inputBox.value;
    await v.commands.executeCommand(
      "setContext",
      "p4Workbench.hasDefaultFiles",
      hasDefault,
    );
  }
  private resources(
    cwd: string,
    connectionId: number,
    opened: Row[],
    shelf?: Row,
  ) {
    const list: v.SourceControlResourceState[] = [];
    const filesByUri = new Map<string, v.FileDecoration>();
    if (shelf) {
      for (const file of indexed(shelf, "depotFile", fileFields)) {
        const uri = revisionUri(cwd, file.depotFile, "@=" + shelf.change);
        const tooltip = "Shelved · " + file.action + " · #" + shelf.change;
        filesByUri.set(uri.toString(), new v.FileDecoration("S", tooltip));
        const state: ShelvedResource = {
          p4Shelf: {
            connectionId,
            change: shelf.change,
            depot: file.depotFile,
          },
          resourceUri: uri,
          contextValue: "p4Shelved",
          decorations: {
            faded: true,
            tooltip,
            strikeThrough: /delete/.test(file.action),
          },
          command: command(
            "changeFileDiff",
            "Compare shelved file with depot",
            cwd,
            shelf.change,
            "shelved",
            file,
            shelf.client,
            false, // SCM appends preserveFocus to custom command arguments.
          ),
        };
        list.push(state);
      }
    }
    for (const r of opened) {
      const id = r.change || "default";
      const uri = v.Uri.file(r.clientFile);
      const action = fileAction(r.action);
      const tooltip = [action?.label ?? r.action, syncLabel(r)]
        .filter(Boolean)
        .join(" · ");
      if (action)
        filesByUri.set(
          uri.toString(),
          new v.FileDecoration(
            action.badge,
            tooltip,
            new v.ThemeColor(
              "gitDecoration." + action.color + "ResourceForeground",
            ),
          ),
        );
      const deleted = /delete/.test(r.action);
      const diff = {
        command: "p4Workbench.openScmDiff",
        title: deleted ? "Review deletion" : "Compare with synced revision",
        arguments: [
          revisionUri(
            cwd,
            r.depotFile,
            Number(r.haveRev) ? "#" + r.haveRev : "",
          ),
          deleted ? revisionUri(cwd, r.depotFile, "") : uri,
          path.basename(r.clientFile) +
            (deleted ? " · deleted" : " · have ↔ working"),
        ],
      };
      const state: OpenedResource = {
        p4Source: {
          connectionId,
          depotFile: r.depotFile,
          change: id,
          action: r.action,
        },
        resourceUri: uri,
        contextValue: deleted ? "p4Deleted" : "p4Opened",
        command: diff,
        decorations: {
          tooltip: tooltip + " · " + r.depotFile,
          strikeThrough: deleted,
        },
      };
      list.push(state);
    }
    return { states: list, decorations: filesByUri };
  }
  dispose() {
    this.disposed = true;
    this.sequence++;
    this.decorations.dispose();
    this.control?.dispose();
  }
}
