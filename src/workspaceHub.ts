import * as v from "vscode";
import * as path from "node:path";
import { homedir } from "node:os";
import { readdir } from "node:fs/promises";
import { tagged, type Row } from "./p4";
import { Session } from "./session";

type HubItem = v.TreeItem & { client?: Row };

async function destinations(client: Row, signal: AbortSignal) {
  const roots = [...new Set([client.Root, client.AltRoots0, client.AltRoots1])];
  const folders: string[] = [];
  const files = new Map<string, string>();
  for (const root of roots) {
    if (!root || !path.isAbsolute(root) || signal.aborted) continue;
    // A volume-wide client can map unrelated projects. Inspect only its top level.
    const recursive = path.resolve(root) !== path.parse(root).root;
    const pending = [root];
    while (pending.length && !signal.aborted) {
      const dir = pending.pop()!;
      const entries = await readdir(dir, { withFileTypes: true }).catch((e) => {
        if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(e.code))
          return undefined;
        throw e;
      });
      if (!entries) continue;
      if (dir === root) folders.push(root);
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (
          entry.isFile() &&
          entry.name.toLowerCase().endsWith(".code-workspace")
        ) {
          files.set(full, path.relative(root, dir));
        } else if (
          entry.isDirectory() &&
          recursive &&
          ![".git", ".p4root", "node_modules"].includes(entry.name)
        )
          pending.push(full);
      }
    }
  }
  if (signal.aborted) return [];
  const isWorkspace = files.size > 0;
  const action = isWorkspace ? "Open Workspace" : "Open Folder";
  return (isWorkspace ? [...files.keys()] : folders).sort().map((file) => {
    const uri = v.Uri.file(file);
    const item = new v.TreeItem(path.basename(file) || file);
    item.resourceUri = uri;
    const parent = folders.length > 1 ? path.dirname(file) : files.get(file);
    item.description = [action, parent].filter(Boolean).join(" · ");
    item.iconPath = new v.ThemeIcon(isWorkspace ? "window" : "folder-opened");
    item.tooltip = action + "\n" + file;
    item.accessibilityInformation = { label: action + ", " + file };
    item.command = {
      command: "vscode.openFolder",
      title: action,
      arguments: [uri, { forceNewWindow: true }],
    };
    return item;
  });
}

export class WorkspaceHub implements v.TreeDataProvider<HubItem>, v.Disposable {
  private readonly changed = new v.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private readonly view: v.TreeView<HubItem>;
  private controller = new AbortController();

  constructor(private readonly session: Session) {
    this.view = v.window.createTreeView("depotStudio.workspaceHub", {
      treeDataProvider: this,
    });
  }
  getTreeItem(item: HubItem) {
    return item;
  }
  refresh() {
    this.controller.abort();
    this.controller = new AbortController();
    this.changed.fire();
  }
  dispose() {
    this.controller.abort();
    this.changed.dispose();
    this.view.dispose();
  }
  async getChildren(parent?: HubItem): Promise<HubItem[]> {
    const signal = this.controller.signal;
    try {
      if (parent) {
        if (!parent.client) return [];
        const items = await destinations(parent.client, signal);
        return items.length || signal.aborted
          ? items
          : [new v.TreeItem("No accessible client root on this host")];
      }
      if (!v.workspace.isTrusted) return [];
      const s = this.session;
      const cwd =
        s.cwd || v.workspace.workspaceFolders?.[0]?.uri.fsPath || homedir();
      const info = s.cwd
        ? s.info
        : (await tagged(s.exe, cwd, ["info"], { signal, timeout: 15000 }))[0];
      if (!info?.userName)
        throw new Error("P4 could not identify the current user.");
      const clients = await tagged(
        s.exe,
        cwd,
        ["clients", "-u", info.userName],
        { signal },
      );
      if (signal.aborted) return [];
      this.view.description = info.userName;
      this.view.message = clients.length
        ? undefined
        : "No client workspaces owned by " + info.userName + ".";
      return clients.map((client) => {
        const foreign =
          client.Host &&
          client.Host.toLowerCase() !== info.clientHost?.toLowerCase();
        const item: HubItem = new v.TreeItem(
          client.client,
          foreign
            ? v.TreeItemCollapsibleState.None
            : v.TreeItemCollapsibleState.Collapsed,
        );
        item.id = client.client;
        item.description = foreign ? "On " + client.Host : client.Root;
        item.tooltip = [client.client, client.Root, client.Host, client.Stream]
          .filter(Boolean)
          .join("\n");
        item.iconPath = new v.ThemeIcon(foreign ? "remote" : "root-folder");
        if (!foreign) item.client = client;
        return item;
      });
    } catch (error) {
      if (signal.aborted) return [];
      const message = error instanceof Error ? error.message : String(error);
      if (parent) return [new v.TreeItem(message)];
      this.view.description = undefined;
      this.view.message =
        message + " Check the P4 connection and refresh the hub.";
      return [];
    }
  }
}
