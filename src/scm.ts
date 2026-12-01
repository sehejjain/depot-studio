import * as v from "vscode";
import * as path from "node:path";
import { Session, command, revisionUri, firstLine } from "./session";
import { localSpec } from "./p4";
import type { Actions } from "./actions";

export class Scm {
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
      if (ok && control === this.control && control.inputBox.value === draft)
        control.inputBox.value = "";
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
      this.groups.clear();
      this.identity = cwd + "|" + info.clientName;
      this.control = v.scm.createSourceControl(
        "depotStudio",
        "Perforce · " + info.clientName,
        v.Uri.file(info.clientRoot),
      );
      this.control.inputBox.placeholder = "Describe the default changelist";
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
        "depotFile,clientFile,change,action,haveRev",
        "//" + info.clientName + "/...",
      ]),
      this.s.query(cwd, ["changes", "-s", "pending", "-c", info.clientName]),
    ]);
    if (seq !== this.sequence || !this.control) return;
    const changes = new Map<string, v.SourceControlResourceState[]>();
    const labels = new Map<string, string>([["default", "Default changelist"]]);
    changes.set("default", []);
    for (const c of pending) {
      if (!c.change) continue;
      labels.set(
        c.change,
        ["CL " + c.change, firstLine(c.desc)].filter(Boolean).join(" · "),
      );
      changes.set(c.change, []);
    }
    for (const r of rows) {
      if (!r.clientFile || !r.action) continue;
      const id = r.change || "default";
      const uri = v.Uri.file(r.clientFile);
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
        contextValue: "p4Opened",
        command: diff,
        decorations: { tooltip: r.action, strikeThrough: deleted },
      });
      changes.set(id, list);
    }
    for (const [id, g] of this.groups)
      if (!changes.has(id)) {
        g.dispose();
        this.groups.delete(id);
      }
    let count = 0;
    for (const [id, files] of changes) {
      let group = this.groups.get(id);
      const label = labels.get(id) ?? "CL " + id;
      if (!group) {
        group = this.control.createResourceGroup("cl-" + id, label);
        group.hideWhenEmpty = false;
        this.groups.set(id, group);
      }
      group.label = label;
      group.resourceStates = files;
      count += files.length;
    }
    this.control.count = count;
  }
  dispose() {
    this.sequence++;
    this.control?.dispose();
  }
}
