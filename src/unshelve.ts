import * as v from "vscode";
import * as path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { fileFields, indexed, type QueryOptions, type Row } from "./p4";
import { Session } from "./session";

const pending = new WeakSet<Session>();
const stale =
  "The shelf or destination changed. Preview the selected files again.";
const targetName = (id: string) => (id === "default" ? "default" : "#" + id);
const identity = (info: Row) =>
  JSON.stringify([
    info.serverAddress,
    info.serverID,
    info.serverRoot,
    info.userName,
    info.clientName,
    info.clientRoot,
    info.clientStream,
    info.caseHandling,
  ]);

async function shelf(s: Session, cwd: string, source: string) {
  const [[form], records] = await Promise.all([
    s.query(cwd, ["describe", "-s", "-S", source]),
    s.query(cwd, ["fstat", "-Rs", "-Or", "-e", source, "//..."]),
  ]);
  if (
    form?.change !== source ||
    form.status !== "pending" ||
    form.shelved === undefined
  )
    throw new Error("Shelf #" + source + " is unavailable.");
  const details = new Map(records.map((row) => [row.depotFile, row]));
  const files = indexed(form, "depotFile", [...fileFields, "digest"]);
  for (const file of files) {
    // Depot paths in tagged output already contain Perforce's literal escapes.
    if (
      !file.depotFile.startsWith("//") ||
      /[@#*\r\n\0]|\.\.\./.test(file.depotFile)
    )
      throw new Error("Perforce returned an invalid depot path.");
    const meta = details.get(file.depotFile);
    if (meta) {
      file.movedFile = meta.movedFile || "";
      file.relations = JSON.stringify(
        Object.keys(meta)
          .filter(
            (key) => /^resolve[A-Z].*\d+$/.test(key) || key === "movedRev",
          )
          .sort()
          .map((key) => [key, meta[key]]),
      );
    }
  }
  return { files, owner: form.user, client: form.client };
}

function choices(files: Row[], initialDepot?: string) {
  const members = new Map(files.map((file) => [file.depotFile, file]));
  const seen = new Set<string>();
  const result = [];
  for (const file of files) {
    if (seen.has(file.depotFile)) continue;
    const group = [file];
    let issue = "";
    if (file.action.startsWith("move/")) {
      const partner = members.get(file.movedFile);
      if (
        partner?.movedFile === file.depotFile &&
        partner.action ===
          (file.action === "move/add" ? "move/delete" : "move/add")
      ) {
        group.push(partner);
        if (group[0].action === "move/add") group.reverse();
      } else issue = "The full move pair is unavailable in this workspace.";
    }
    for (const entry of group) seen.add(entry.depotFile);
    result.push({
      label: group
        .map((entry) => path.posix.basename(entry.depotFile))
        .join(" → "),
      description:
        group.length === 2 ? "move" : file.action + " · " + file.type,
      detail:
        (issue ? issue + " " : "") +
        group.map((entry) => entry.depotFile).join(" → "),
      picked: group.some((entry) => entry.depotFile === initialDepot),
      files: group,
      issue,
    });
  }
  return result;
}

const localKey = (file: string) =>
  process.platform === "linux" ? file : file.toLowerCase();
function checkBuffers(paths: string[]) {
  const keys = new Set(paths.map(localKey));
  const dirty = v.workspace.textDocuments.find(
    (doc) =>
      doc.isDirty &&
      doc.uri.scheme === "file" &&
      keys.has(localKey(doc.uri.fsPath)),
  );
  if (dirty)
    throw new Error(
      "Save or discard the unsaved changes to " +
        dirty.fileName +
        " before unshelving.",
    );
}

// Resolve existing ancestor directories so that missing nested directories are
// supported, but a directory symlink cannot redirect a write outside the client.
export async function physicalDirectory(dir: string): Promise<string> {
  try {
    return await realpath(dir);
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code !== "ENOENT" ||
      path.dirname(dir) === dir
    )
      throw error;
    return path.join(
      await physicalDirectory(path.dirname(dir)),
      path.basename(dir),
    );
  }
}

// Use P4's file-list input once direct arguments would approach Windows'
// process command-line limit. Keep the entire selection in a single server
// command for move pairs and for the final mutation.
export function queryFiles(
  s: Session,
  cwd: string,
  args: string[],
  files: string[],
  options?: QueryOptions,
) {
  if (files.reduce((length, name) => length + name.length + 3, 0) < 12_000)
    return s.query(cwd, [...args, ...files], options);
  return s.query(cwd, ["-b", String(files.length), "-x", "-", ...args], {
    ...options,
    input: files.join("\n") + "\n",
  });
}

function destinationMaps(rows: Row[]) {
  const paths = new Map<string, Set<string>>();
  for (const row of rows) {
    if (!row.path || !row.depotFile) continue;
    const names = paths.get(row.depotFile) ?? new Set<string>();
    if (row.unmap !== undefined) names.delete(row.path);
    else names.add(row.path);
    paths.set(row.depotFile, names);
  }
  return paths;
}

async function preview(
  s: Session,
  cwd: string,
  source: string,
  destination: string,
  selected: Row[],
  depotArgs: string[],
  connection: number,
  sourceOwner: string,
  sourceClient: string,
) {
  const [[info], target, mapped, states, changed, resolves] = await Promise.all(
    [
      s.query(cwd, ["info"]),
      destination === "default"
        ? Promise.resolve([] as Row[])
        : s.query(cwd, ["describe", "-s", destination]),
      queryFiles(s, cwd, ["where"], depotArgs),
      queryFiles(
        s,
        cwd,
        [
          "fstat",
          "-Or",
          "-T",
          "depotFile,clientFile,haveRev,headRev,headAction,headChange,action,actionOwner,change,unresolved",
        ],
        depotArgs,
      ),
      queryFiles(s, cwd, ["diff", "-se"], depotArgs),
      queryFiles(s, cwd, ["resolve", "-n"], depotArgs),
    ],
  );
  if (
    !info ||
    s.connectionId !== connection ||
    s.cwd !== cwd ||
    identity(info) !== identity(s.info)
  )
    throw new Error(
      "The Perforce connection changed. Reconnect and preview the shelf again.",
    );
  if (
    destination !== "default" &&
    (target[0]?.change !== destination ||
      target[0].status !== "pending" ||
      target[0].user !== info.userName ||
      target[0].client !== info.clientName)
  )
    throw new Error(
      "Choose a pending destination changelist owned by this user and client.",
    );
  const members = new Map(selected.map((file) => [file.depotFile, file]));
  for (const file of selected) {
    if (!/^(move\/delete|delete|purge)$/.test(file.action) && !file.digest)
      throw new Error(
        "Perforce did not return the shelf digest for " + file.depotFile + ".",
      );
  }
  for (const row of states) {
    if (row.unresolved !== undefined)
      throw new Error(
        "Resolve the existing pending conflict before unshelving " +
          row.depotFile +
          ".",
      );
    if (
      row.action &&
      (row.action !== "edit" ||
        members.get(row.depotFile)?.action !== "edit" ||
        row.change !== destination ||
        row.actionOwner !== info.userName)
    )
      throw new Error(
        "Already open in the workspace (" +
          row.action +
          ", " +
          targetName(row.change) +
          "): " +
          row.depotFile,
      );
  }
  if (resolves.length)
    throw new Error(
      "Resolve the existing pending conflict before unshelving " +
        (resolves[0].clientFile || resolves[0].fromFile || depotArgs[0]) +
        ".",
    );
  if (changed.length)
    throw new Error(
      "The workspace has local changes to " +
        (changed[0].depotFile || changed[0].clientFile || depotArgs[0]) +
        ".",
    );

  // P4 info reports the active alternate root. A null-root client maps
  // absolute local paths directly and may span several drives.
  const clientRoot =
    info.clientRoot.toLowerCase() === "null"
      ? undefined
      : await realpath(info.clientRoot);
  const maps = destinationMaps(mapped);
  const locations = [];
  const used = new Set<string>();
  const byDepot = new Map(states.map((row) => [row.depotFile, row]));
  const directories = new Map<string, string>();
  for (const file of selected) {
    const candidates = maps.get(file.depotFile);
    const mappedPath: string | undefined = candidates?.values().next().value;
    if (candidates?.size !== 1 || !mappedPath || !path.isAbsolute(mappedPath))
      throw new Error(
        "No unique destination in this client's view for " +
          file.depotFile +
          ".",
      );
    const local = path.normalize(mappedPath);
    const parent = path.dirname(local);
    let directory = directories.get(parent);
    if (directory === undefined) {
      directory = await physicalDirectory(parent);
      directories.set(parent, directory);
    }
    const actual = path.join(directory, path.basename(local));
    const rel = clientRoot && path.relative(clientRoot, actual);
    if (
      (rel !== undefined &&
        (!rel ||
          rel === ".." ||
          rel.startsWith(".." + path.sep) ||
          path.isAbsolute(rel))) ||
      used.has(localKey(actual))
    )
      throw new Error(
        "No unique destination inside the client root for " +
          file.depotFile +
          ".",
      );
    used.add(localKey(actual));
    const state = byDepot.get(file.depotFile);
    const stat = await lstat(local).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (
      stat &&
      (!Number(state?.haveRev) || !(stat.isFile() || stat.isSymbolicLink()))
    )
      throw new Error(
        "A local file or directory already exists at " + local + ".",
      );
    if (!stat && Number(state?.haveRev))
      throw new Error("The synced workspace file is missing at " + local + ".");
    locations.push({
      depot: file.depotFile,
      local,
      actual,
      state,
      stamp: stat && [
        stat.dev,
        stat.ino,
        stat.mode,
        stat.size,
        stat.mtimeMs,
        stat.ctimeMs,
      ],
    });
  }
  const paths = locations.flatMap((item) => [item.local, item.actual]);
  checkBuffers(paths);
  const args = ["-Af", "-s", source, "-c", destination];
  const plan = await queryFiles(
    s,
    cwd,
    ["unshelve", "-n", ...args],
    depotArgs,
    { includeWarnings: true },
  );
  checkResult(plan, depotArgs);
  const current = await shelf(s, cwd, source);
  const live = new Map(current.files.map((file) => [file.depotFile, file]));
  if (
    current.owner !== sourceOwner ||
    current.client !== sourceClient ||
    selected.some(
      (file) =>
        JSON.stringify(live.get(file.depotFile)) !== JSON.stringify(file),
    )
  )
    throw new Error(stale);
  return {
    args,
    paths,
    locations,
    plan,
    key: JSON.stringify([identity(info), locations, plan]),
  };
}

function checkResult(rows: Row[], files: string[]) {
  const warning = rows.find((row) => row.severity !== undefined);
  if (warning) throw new Error(String(warning.data).trim());
  const actual = rows
    .filter((row) => row.depotFile)
    .map((row) => row.depotFile)
    .sort();
  const expected = [...files].sort();
  if (
    actual.length !== expected.length ||
    actual.some((name, i) => name !== expected[i])
  )
    throw new Error(
      "Perforce did not report exactly the selected files. Check the workspace view and shelf.",
    );
}

export async function unshelveSelected(
  s: Session,
  cwd: string,
  source: string,
  destination: string,
  confirm: (title: string, detail: string) => Promise<boolean>,
  initialDepot?: string,
) {
  if (!/^[1-9]\d*$/.test(source) || !/^(default|[1-9]\d*)$/.test(destination))
    throw new Error("Choose a numbered shelf and a pending destination.");
  const connection = s.connectionId;
  const original = await shelf(s, cwd, source);
  const items = choices(original.files, initialDepot);
  if (!items.length)
    throw new Error("Shelf #" + source + " has no shelved files.");
  if (initialDepot && !items.some((item) => item.picked))
    throw new Error("The selected file is no longer on this shelf.");
  const target = targetName(destination);
  const pick = await s.pages.pick(items, {
    title: "Unshelve #" + source + " into " + target,
    placeHolder:
      original.owner +
      "@" +
      original.client +
      " → " +
      s.info.userName +
      "@" +
      s.info.clientName,
    actionLabel: "Preview selected files",
    canPickMany: true,
  });
  if (!pick?.length) return false;
  const issue = pick.find((item) => item.issue);
  if (issue) throw new Error(issue.detail);
  const files = pick.flatMap((item) => item.files);
  const names = files.map((file) => file.depotFile);
  const fileCount = names.length + (names.length === 1 ? " file" : " files");
  const read = () =>
    preview(
      s,
      cwd,
      source,
      destination,
      files,
      names,
      connection,
      original.owner,
      original.client,
    );
  const first = await read();
  const actions = new Map(first.plan.map((row) => [row.depotFile, row.action]));
  const message = [
    "Source #" + source + " · " + original.owner + "@" + original.client,
    "Destination " + target + " · " + s.info.userName + "@" + s.info.clientName,
    ...first.locations.map(
      (item) => actions.get(item.depot) + " " + item.depot + " → " + item.local,
    ),
    ...first.locations
      .filter((item) => item.state?.action === "edit")
      .map(
        (item) =>
          "Preserve the existing workspace edit for resolve: " + item.local,
      ),
    ...first.plan
      .filter((row) => row.data)
      .map((row) => String(row.data).trim()),
  ].join("\n");
  if (
    !(await confirm(
      "Unshelve " + fileCount + " from #" + source + " into " + target + "?",
      message,
    ))
  )
    return false;
  if (pending.has(s))
    throw new Error("Another unshelve is applying in this workspace.");
  pending.add(s);
  try {
    const latest = await read();
    if (latest.key !== first.key || s.connectionId !== connection)
      throw new Error(stale);
    checkBuffers(latest.paths);
    try {
      const applied = await queryFiles(
        s,
        cwd,
        ["unshelve", ...latest.args],
        names,
        { includeWarnings: true, timeout: 15 * 60 * 1000 },
      );
      checkResult(applied, names);
      const unresolved = await queryFiles(s, cwd, ["resolve", "-n"], names);
      s.output.appendLine(message);
      const status = "Unshelved " + fileCount + " into " + target + ".";
      if (unresolved.length)
        void v.window.showWarningMessage(
          status + " Review pending resolves before submitting.",
        );
      else void v.window.setStatusBarMessage(status, 5000);
      return true;
    } catch (error) {
      throw new Error(
        "Check the pending files in " +
          target +
          " before retrying. Perforce may have applied part of the selection. " +
          (error instanceof Error ? error.message : String(error)),
      );
    } finally {
      s.changed.fire();
    }
  } finally {
    pending.delete(s);
  }
}
