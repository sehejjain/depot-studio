import * as v from "vscode";
import * as path from "node:path";
import { opendir, readFile, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Session, revisionUri } from "./session";

type Folder = { kind: "local" | "depot"; name: string };
type File = { uri: v.Uri; size: number; digest?: string; binary?: boolean };
const limit = 2000,
  maxSize = 8 * 1024 * 1024;
async function choose(side: string): Promise<Folder | undefined> {
  const kind = await v.window.showQuickPick(
    ["Workspace folder", "Depot folder"],
    { title: "Compare folders · " + side },
  );
  if (kind === "Workspace folder") {
    const [folder] =
      (await v.window.showOpenDialog({
        canSelectFiles: false,
        canSelectFolders: true,
        canSelectMany: false,
        openLabel: "Select " + side + " folder",
      })) ?? [];
    if (folder) return { kind: "local", name: folder.fsPath };
  }
  if (kind === "Depot folder") {
    const name = await v.window.showInputBox({
      title: "Choose " + side + " depot folder",
      prompt: "Depot directory, for example //depot/main",
      validateInput: (s) =>
        /^\/\/[^/]+/.test(s) && !/[#@*\r\n]/.test(s) && !s.includes("...")
          ? undefined
          : "Enter a depot directory without a revision or wildcard.",
    });
    if (name) return { kind: "depot", name: name.replace(/\/+$/, "") };
  }
}
function bounded(size: number) {
  if (size > limit)
    throw new Error(
      "Folder comparison supports 2,000 files per side. Select a smaller directory.",
    );
}
function check(token: v.CancellationToken) {
  if (token.isCancellationRequested) throw new v.CancellationError();
}
async function scan(
  s: Session,
  cwd: string,
  folder: Folder,
  token: v.CancellationToken,
): Promise<Map<string, File>> {
  const map = new Map<string, File>();
  if (folder.kind === "depot") {
    const rows = await s.query(cwd, [
      "fstat",
      "-Ol",
      "-m",
      String(limit + 1),
      "-T",
      "depotFile,headRev,headType,headAction,fileSize,digest",
      folder.name + "/...",
    ]);
    bounded(rows.length);
    for (const f of rows)
      if (f.depotFile && f.headRev && !/delete|purge/.test(f.headAction))
        map.set(
          f.depotFile
            .slice(folder.name.length + 1)
            .replace(/%(23|40|25|2a)/gi, (code) =>
              String.fromCharCode(parseInt(code.slice(1), 16)),
            ),
          {
            uri: revisionUri(cwd, f.depotFile, "#" + f.headRev),
            size: Number(f.fileSize),
            digest: f.digest,
            binary: !/^(text|unicode|utf\d+)/.test(f.headType),
          },
        );
  } else {
    async function walk(dir: string) {
      for await (const entry of await opendir(dir)) {
        check(token);
        if (entry.name === ".git" || entry.name === ".p4root") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        if (entry.isFile()) {
          map.set(path.relative(folder.name, full).split(path.sep).join("/"), {
            uri: v.Uri.file(full),
            size: (await stat(full)).size,
          });
          bounded(map.size);
        }
      }
    }
    await walk(folder.name);
  }
  return map;
}
async function digest(file: File) {
  if (file.digest) return file.digest.toUpperCase();
  const bytes = await readFile(file.uri.fsPath);
  if (bytes.includes(0)) file.binary = true;
  return createHash("md5").update(bytes).digest("hex").toUpperCase();
}

export async function folderDiff(
  s: Session,
  cwd: string,
  left: Folder,
  right: Folder,
  token: v.CancellationToken,
) {
  const [a, b] = await Promise.all([
    scan(s, cwd, left, token),
    scan(s, cwd, right, token),
  ]);
  const changes: [v.Uri, v.Uri | undefined, v.Uri | undefined][] = [];
  let skipped = 0;
  for (const name of [...new Set([...a.keys(), ...b.keys()])].sort()) {
    check(token);
    const l = a.get(name),
      r = b.get(name);
    if (l?.digest && r?.digest && l.digest === r.digest) continue;
    if (
      (l && l.size > maxSize) ||
      (r && r.size > maxSize) ||
      l?.binary ||
      r?.binary
    ) {
      skipped++;
      continue;
    }
    const [ld, rd] = await Promise.all([
      l ? digest(l) : undefined,
      r ? digest(r) : undefined,
    ]);
    if (ld === rd) continue;
    if (l?.binary || r?.binary) {
      skipped++;
      continue;
    }
    if (l && r && (l.uri.scheme === "file" || r.uri.scheme === "file")) {
      const [one, two] = await Promise.all([
        v.workspace.openTextDocument(l.uri),
        v.workspace.openTextDocument(r.uri),
      ]);
      if (
        one.getText().replace(/\r\n/g, "\n") ===
        two.getText().replace(/\r\n/g, "\n")
      )
        continue;
    }
    // The resource path is the relative comparison key, including for depot-only files.
    changes.push([
      v.Uri.from({ scheme: "depot-folder", path: "/" + name }),
      l?.uri,
      r?.uri,
    ]);
  }
  return { changes, skipped };
}
export async function compareFolders(s: Session) {
  const cwd = await s.directory();
  if (!cwd) return;
  const left = await choose("left");
  if (!left) return;
  const right = await choose("right");
  if (!right) return;
  try {
    const { changes, skipped } = await v.window.withProgress(
      {
        location: v.ProgressLocation.Notification,
        cancellable: true,
        title: "Comparing folder contents",
      },
      (_, token) => folderDiff(s, cwd, left, right, token),
    );
    if (skipped || !changes.length)
      void v.window.showInformationMessage(
        changes.length +
          " changed text files. " +
          skipped +
          " binary or oversized files omitted.",
      );
    if (changes.length)
      await v.commands.executeCommand(
        "vscode.changes",
        path.basename(left.name) + " ↔ " + path.basename(right.name),
        changes,
      );
  } catch (e) {
    if (!(e instanceof v.CancellationError)) throw e;
  }
}
