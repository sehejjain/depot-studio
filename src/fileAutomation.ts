import * as v from "vscode";
import * as path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { localSpec } from "./p4";
import { Session } from "./session";

const options = {
  edit: "autoEditOnSave",
  add: "autoAddOnCreate",
  delete: "autoDeleteOnRemove",
} as const;
type Operation = keyof typeof options;

async function existsAsFile(file: string) {
  try {
    return (await lstat(file)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function inside(root: string, dir: string) {
  const relative = path.relative(root, dir);
  return (
    !path.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(".." + path.sep)
  );
}

export class FileAutomation implements v.Disposable {
  private readonly subscriptions: v.Disposable[];
  private readonly active = new Map<string, Promise<void>>();
  private readonly controller = new AbortController();
  private refreshNeeded = false;

  constructor(private readonly session: Session) {
    this.subscriptions = [
      v.workspace.onWillSaveTextDocument((e) => {
        if (!e.document.isDirty) return;
        const job = this.enqueue(e.document.uri, "edit");
        if (job) e.waitUntil(job);
      }),
      v.workspace.onDidCreateFiles((e) => this.files(e.files, "add")),
      v.workspace.onDidDeleteFiles((e) => this.files(e.files, "delete")),
    ];
  }

  private enabled(uri: v.Uri, op: Operation) {
    return (
      !this.controller.signal.aborted &&
      !!this.session.cwd &&
      v.workspace.isTrusted &&
      uri.scheme === "file" &&
      !!v.workspace.getWorkspaceFolder(uri) &&
      v.workspace
        .getConfiguration("p4Workbench", uri)
        .get<boolean>(options[op], false)
    );
  }

  private files(uris: readonly v.Uri[], op: Operation) {
    // Bulk Explorer operations can contain hundreds of files.
    let previous: Promise<void> | undefined;
    for (const uri of uris)
      previous = this.enqueue(uri, op, previous) || previous;
  }

  private enqueue(uri: v.Uri, op: Operation, previous?: Promise<void>) {
    if (!this.enabled(uri, op)) return;
    const key = uri.toString();
    const connection = this.session.connectionId;
    const prior = this.active.get(key);
    const job: Promise<void> = Promise.all([prior, previous])
      .then(() => this.apply(uri, op, connection))
      .catch((error) => {
        if (this.controller.signal.aborted) return;
        this.session.output.appendLine(
          "Automatic " + op + " of " + uri.fsPath + ": " + String(error),
        );
        void v.window.setStatusBarMessage(
          "$(warning) P4 Workbench: Automatic " +
            op +
            " failed. See the output for details.",
          8000,
        );
      })
      .finally(() => {
        if (this.active.get(key) === job) this.active.delete(key);
        if (
          !this.active.size &&
          this.refreshNeeded &&
          !this.controller.signal.aborted
        ) {
          this.refreshNeeded = false;
          this.session.changed.fire();
        }
      });
    this.active.set(key, job);
    return job;
  }

  private async apply(uri: v.Uri, op: Operation, connection: number) {
    const s = this.session;
    if (s.connectionId !== connection || !this.enabled(uri, op)) return;
    const local = uri.fsPath;
    const dir = path.dirname(local);
    const spec = localSpec(local);
    const folder = v.workspace.getWorkspaceFolder(uri)!;
    const signal = this.controller.signal;
    const present = await existsAsFile(local);
    if (op === "delete" ? present !== undefined : present !== true) return;
    // Windows clients may use a null root to map files on multiple drives.
    const root = s.info.clientRoot;
    if (
      !root ||
      (!path.isAbsolute(root) &&
        !(process.platform === "win32" && root === "null"))
    )
      return;
    const [physicalDir, workspaceRoot, activeRoot] = await Promise.all([
      realpath(dir),
      realpath(folder.uri.fsPath),
      path.isAbsolute(root) ? realpath(root) : undefined,
    ]);
    if (
      !inside(workspaceRoot, physicalDir) ||
      (activeRoot && !inside(activeRoot, physicalDir))
    )
      return;
    // A nested P4CONFIG may resolve to another server, user or client.
    const [info] = await s.query(dir, ["info"], { signal });
    if (
      !info?.clientRoot ||
      ![
        "serverAddress",
        "serverID",
        "serverRoot",
        "clientName",
        "userName",
        "clientStream",
      ].every((key) => info[key] === s.info[key]) ||
      info.clientRoot !== root
    )
      return;

    const [rows, mappings] = await Promise.all([
      s.query(
        dir,
        [
          "fstat",
          "-T",
          "depotFile,clientFile,haveRev,headAction,headType,action,isMapped",
          spec,
        ],
        { signal },
      ),
      op === "add"
        ? s.query(dir, ["where", spec], { signal })
        : Promise.resolve([]),
    ]);
    if (rows.length > 1) return;
    const file = rows[0];
    if (file?.action) return;

    let args: string[];
    if (op === "add") {
      const [mapping] = mappings;
      if (
        mappings.length !== 1 ||
        mapping.unmap !== undefined ||
        path.normalize(mapping.path || "") !== path.normalize(local) ||
        (file &&
          (Number(file.haveRev) || !/delete|purge/.test(file.headAction)))
      )
        return;
      // ignores writes plain text even with -ztag. An empty result means unignored.
      if ((await s.raw(dir, ["ignores", "-i", local], { signal })).trim())
        return;
      args = /[%@#*]/.test(local) ? ["add", "-f", local] : ["add", spec];
    } else {
      if (
        file?.isMapped === undefined ||
        !Number(file.haveRev) ||
        !file.depotFile ||
        path.normalize(file.clientFile || "") !== path.normalize(local) ||
        file.headType?.startsWith("symlink")
      )
        return;
      // -k records a removal without deleting a file recreated during this event.
      args =
        op === "delete"
          ? ["delete", "-k", file.depotFile]
          : ["edit", file.depotFile];
    }
    const current = await existsAsFile(local);
    if (
      s.connectionId !== connection ||
      !this.enabled(uri, op) ||
      (op === "delete" ? current !== undefined : current !== true)
    )
      return;
    const result = await s.query(dir, args, { signal, includeWarnings: true });
    if (!result.some((r) => r.action === op)) {
      throw new Error(
        result.find((r) => r.data)?.data?.trim() ||
          "Perforce did not open the file for " + op + ".",
      );
    }
    this.refreshNeeded = true;
  }

  async idle() {
    await Promise.all(this.active.values());
  }

  dispose() {
    this.controller.abort();
    for (const subscription of this.subscriptions) subscription.dispose();
  }
}
