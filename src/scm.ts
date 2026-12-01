import * as v from "vscode";
import * as path from "node:path";
import { Session, command, revisionUri } from "./session";
import { localSpec } from "./p4";

export class Scm {
  private control?: v.SourceControl;
  private groups = new Map<string, v.SourceControlResourceGroup>();
  private identity = "";
  private sequence = 0;
  constructor(private s: Session) {}
  async refresh() {
    const { cwd, info } = this.s;
    const seq = ++this.sequence;
    if (!cwd) return;
    if (this.identity !== cwd + "|" + info.clientName) {
      this.control?.dispose();
      this.groups.clear();
      this.identity = cwd + "|" + info.clientName;
      this.control = v.scm.createSourceControl(
        "depotStudio",
        "Perforce · " + info.clientName,
        v.Uri.file(info.clientRoot),
      );
      this.control.inputBox.visible = false;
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
    const rows = await this.s.query(cwd, [
      "fstat",
      "-Ro",
      "-T",
      "depotFile,clientFile,change,action,haveRev",
      "//" + info.clientName + "/...",
    ]);
    if (seq !== this.sequence || !this.control) return;
    const changes = new Map<string, v.SourceControlResourceState[]>();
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
      if (!group) {
        group = this.control.createResourceGroup(
          "cl-" + id,
          id === "default" ? "Default changelist" : "CL " + id,
        );
        this.groups.set(id, group);
      }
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
