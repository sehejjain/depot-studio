import * as v from "vscode";
import * as path from "node:path";
import { Session, command } from "./session";
import { localSpec } from "./p4";
import { syncLabel } from "./fileStatus";

export class FileSync {
  readonly item = v.window.createStatusBarItem(
    "p4Workbench.fileSync",
    v.StatusBarAlignment.Left,
    29,
  );
  private request?: AbortController;
  constructor(private s: Session) {
    this.item.name = "Perforce file sync";
  }
  async update(uri = v.window.activeTextEditor?.document.uri) {
    this.request?.abort();
    this.item.hide();
    if (
      !this.s.cwd ||
      uri?.scheme !== "file" ||
      !v.workspace
        .getConfiguration("p4Workbench", uri)
        .get("showFileSyncStatus", true) ||
      v.workspace.getWorkspaceFolder(uri) !==
        v.workspace.getWorkspaceFolder(v.Uri.file(this.s.cwd))
    )
      return;
    const request = (this.request = new AbortController());
    try {
      const [file] = await this.s.query(
        path.dirname(uri.fsPath),
        [
          "fstat",
          "-Rc",
          "-T",
          "depotFile,haveRev,headRev,headAction,action,headChange",
          localSpec(uri.fsPath),
        ],
        { signal: request.signal },
      );
      const label = file && syncLabel(file);
      if (request.signal.aborted || !label) return;
      const incoming =
        Number(file.headRev) > Number(file.haveRev || 0) &&
        !(!file.haveRev && /delete|purge/.test(file.headAction));
      this.item.text =
        (incoming ? "$(cloud-download) " : "$(versions) ") + label;
      this.item.tooltip = [
        file.depotFile,
        "Workspace: " +
          (file.haveRev ? "rev " + file.haveRev : "no synced revision"),
        "Depot: " +
          (file.headRev
            ? "rev " + file.headRev + " · #" + file.headChange
            : "no submitted revision"),
        "Click to preview incoming revisions for this file.",
      ].join("\n");
      this.item.command = command("syncPreview", "Preview file sync", uri);
      this.item.show();
      return label;
    } catch (e) {
      if (!request.signal.aborted) this.s.output.appendLine(String(e));
    }
  }
  dispose() {
    this.request?.abort();
    this.item.dispose();
  }
}
