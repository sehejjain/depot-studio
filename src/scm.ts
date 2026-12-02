import * as v from "vscode";
import * as path from "node:path";
import { Session, command, revisionUri, firstLine } from "./session";
import { fileFields, indexed, localSpec } from "./p4";
import { fileAction, syncLabel } from "./fileStatus";
import type { Actions } from "./actions";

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
  private sequence = 0;
  private drafts = new Map<string, string>();
  private submitting = new Set<v.SourceControl>();
  constructor(private s: Session) {}
  changeId(group: v.SourceControlResourceGroup) {
    for (const [id, current] of this.groups) if (current === group) return id;
    throw new Error(
      "This changelist is no longer in the active workspace. Refresh Source Control.",
    );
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
  async refresh() {
    const { cwd, info } = this.s;
    const seq = ++this.sequence;
    if (!cwd) return;
    if (this.identity !== cwd + "|" + info.clientName) {
      if (this.control)
        this.drafts.set(this.identity, this.control.inputBox.value);
      this.control?.dispose();
      this.files.clear();
      this.decorations.fire(undefined);
      this.groups.clear();
      this.identity = cwd + "|" + info.clientName;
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
      this.s.query(cwd, ["changes", "-s", "pending", "-c", info.clientName]),
    ]);
    if (seq !== this.sequence || !this.control) return;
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
    if (seq !== this.sequence || !this.control) return;
    const ownedShelves = new Set(
      shelves
        .filter(
          (shelf) =>
            shelf.user === info.userName && shelf.client === info.clientName,
        )
        .map((shelf) => shelf.change),
    );
    const changes = new Map<string, v.SourceControlResourceState[]>();
    const labels = new Map<string, string>([["default", "Default changelist"]]);
    changes.set("default", []);
    for (const c of pending) {
      if (!c.change) continue;
      labels.set(
        c.change,
        ["#" + c.change, firstLine(c.desc)].filter(Boolean).join(" · "),
      );
      changes.set(c.change, []);
    }
    const filesByUri = new Map<string, v.FileDecoration>();
    for (const shelf of shelves) {
      const list = changes.get(shelf.change);
      if (!list) continue;
      for (const file of indexed(shelf, "depotFile", fileFields)) {
        const uri = revisionUri(cwd, file.depotFile, "@=" + shelf.change);
        const tooltip = "Shelved · " + file.action + " · #" + shelf.change;
        filesByUri.set(uri.toString(), new v.FileDecoration("S", tooltip));
        list.push({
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
        });
      }
    }
    let openedCount = 0;
    for (const r of rows) {
      if (!r.clientFile || !r.action) continue;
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
      const list = changes.get(id) || [];
      const deleted = /delete/.test(r.action);
      const diff = deleted
        ? {
            command: "vscode.diff",
            title: "Review deletion",
            arguments: [
              revisionUri(cwd, r.depotFile, r.haveRev ? "#" + r.haveRev : ""),
              revisionUri(cwd, r.depotFile, ""),
              path.basename(r.clientFile) + " · deleted",
            ],
          }
        : command("diffHave", "Compare with synced revision", uri);
      list.push({
        resourceUri: uri,
        contextValue: deleted ? "p4Deleted" : "p4Opened",
        command: diff,
        decorations: { tooltip, strikeThrough: deleted },
      });
      changes.set(id, list);
      openedCount++;
    }
    const changed = [
      ...new Set([...this.files.keys(), ...filesByUri.keys()]),
    ].filter((k) => this.files.get(k)?.tooltip !== filesByUri.get(k)?.tooltip);
    this.files = filesByUri;
    if (changed.length)
      this.decorations.fire(changed.map((k) => v.Uri.parse(k)));
    for (const [id, g] of this.groups)
      if (!changes.has(id)) {
        g.dispose();
        this.groups.delete(id);
      }
    for (const [id, files] of changes) {
      let group = this.groups.get(id);
      const label = labels.get(id) ?? "#" + id;
      if (!group) {
        group = this.control.createResourceGroup("cl-" + id, label);
        group.hideWhenEmpty = id === "default";
        this.groups.set(id, group);
      }
      group.label = label;
      group.contextValue = ownedShelves.has(id) ? "p4OwnedShelf" : undefined;
      group.resourceStates = files;
    }
    this.control.count = openedCount;
    const hasDefault = Boolean(changes.get("default")?.length);
    this.control.inputBox.visible = hasDefault || !!this.control.inputBox.value;
    await v.commands.executeCommand(
      "setContext",
      "p4Workbench.hasDefaultFiles",
      hasDefault,
    );
  }
  dispose() {
    this.sequence++;
    this.decorations.dispose();
    this.control?.dispose();
  }
}
