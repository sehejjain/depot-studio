import * as v from "vscode";
import * as path from "node:path";
import { stat } from "node:fs/promises";
import {
  run,
  tagged,
  type Row,
  type RunOptions,
  type QueryOptions,
} from "./p4";
import { SelectionPages } from "./selection";

export class Session {
  cwd = "";
  info: Row = {};
  generation = 0;
  connectionId = 0;
  connectionKey = "";
  readonly changed = new v.EventEmitter<void>();
  readonly connectionChanged = new v.EventEmitter<{
    cwd: string;
    info?: Row;
  }>();
  connectAttempt = 0;
  readonly pages: SelectionPages;
  constructor(
    readonly state: v.ExtensionContext,
    readonly output: v.OutputChannel,
  ) {
    this.pages = new SelectionPages(state.extensionUri);
  }
  get exe() {
    return (
      v.workspace.getConfiguration("p4Workbench").get<string>("executable") ||
      "p4"
    );
  }

  validate(cwd: string) {
    if (
      !v.workspace.isTrusted ||
      !path.isAbsolute(cwd) ||
      !v.workspace.getWorkspaceFolder(v.Uri.file(cwd))
    ) {
      throw new Error(
        "Open and trust the Perforce workspace folder in VS Code.",
      );
    }
    return cwd;
  }
  query(cwd: string, args: string[], options?: QueryOptions) {
    return tagged(this.exe, this.validate(cwd), args, options);
  }
  raw(cwd: string, args: string[], options?: RunOptions) {
    return run(this.exe, this.validate(cwd), args, options);
  }
  async connect(dir?: string) {
    const attempt = ++this.connectAttempt;
    if (!dir) {
      const active = v.window.activeTextEditor?.document.uri;
      const roots = v.workspace.workspaceFolders ?? [];
      const choices = roots.map((f) => ({
        label: f.name,
        description: f.uri.fsPath,
        dir: f.uri.fsPath,
      }));
      if (active?.scheme === "file" && v.workspace.getWorkspaceFolder(active)) {
        const dir = path.dirname(active.fsPath);
        if (!choices.some((c) => c.dir === dir))
          choices.unshift({
            label: "Active file directory",
            description: dir,
            dir,
          });
      }
      if (!choices.length)
        throw new Error("Open a local Perforce workspace folder first.");
      dir =
        choices.length === 1
          ? choices[0].dir
          : (
              await this.pages.pick(choices, {
                title: "Connect to a Perforce workspace",
                actionLabel: "Connect",
              })
            )?.dir;
    }
    if (!dir) return;
    try {
      const [info] = await this.query(dir, ["info"], { timeout: 15000 });
      if (attempt !== this.connectAttempt) return;
      await this.useConnection(dir, info);
    } catch (error) {
      if (attempt === this.connectAttempt && (!this.cwd || this.cwd === dir))
        this.connectionChanged.fire({ cwd: dir });
      throw error;
    }
  }
  async useConnection(dir: string, info: Row | undefined) {
    if (!info?.clientRoot)
      throw new Error(
        "P4 could not identify a client workspace. Check P4CLIENT and P4CONFIG, then reconnect.",
      );
    const connectionKey = JSON.stringify([
      dir,
      info.serverAddress,
      info.serverID,
      info.serverRoot,
      info.userName,
      info.clientName,
      info.clientRoot,
      info.clientStream,
    ]);
    if (connectionKey !== this.connectionKey) {
      if (this.cwd) this.pages.dispose();
      this.connectionKey = connectionKey;
      this.connectionId++;
    }
    this.cwd = dir;
    this.info = info;
    this.generation++;
    await this.state.workspaceState.update("directory", dir);
    if (this.cwd !== dir || this.info !== info) return;
    this.changed.fire();
    this.connectionChanged.fire({ cwd: dir, info });
  }
  async directory() {
    if (!this.cwd) await this.connect();
    return this.cwd;
  }
  async currentFile(uri?: v.Uri) {
    uri ??= v.window.activeTextEditor?.document.uri;
    if (!uri || uri.scheme !== "file")
      throw new Error("Select a workspace file first.");
    this.validate(path.dirname(uri.fsPath));
    return uri;
  }
  async directoryFor(uri: v.Uri) {
    const dir = (await stat(uri.fsPath).catch(() => undefined))?.isDirectory()
      ? uri.fsPath
      : path.dirname(uri.fsPath);
    return this.validate(dir);
  }
  report(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    this.output.appendLine(message);
    void v.window.showErrorMessage(message);
  }
}

export function revisionUri(cwd: string, depot: string, version: string) {
  return v.Uri.from({
    scheme: "p4-revision",
    path: version.startsWith("@=")
      ? "/Shelved" + depot.slice(1)
      : "/" + path.posix.basename(depot),
    query: JSON.stringify({ cwd, depot, version }),
  });
}
export function revisionData(uri: v.Uri): {
  cwd: string;
  depot: string;
  version: string;
} {
  const data = JSON.parse(uri.query);
  if (
    typeof data.cwd !== "string" ||
    typeof data.depot !== "string" ||
    !data.depot.startsWith("//") ||
    /[@#*]|\.\.\./.test(data.depot) ||
    !/^(#[1-9]\d*|@=[1-9]\d*|)$/.test(data.version) ||
    /[\r\n\0]/.test(data.depot)
  )
    throw new Error("Invalid Perforce revision.");
  return data;
}
export function command(
  id: string,
  title: string,
  ...args: unknown[]
): v.Command {
  return { command: "p4Workbench." + id, title, arguments: args };
}
export const firstLine = (s: string) => (s ?? "").trim().split(/\r?\n/)[0];
