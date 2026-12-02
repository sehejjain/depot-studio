import * as v from "vscode";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import type { Actions } from "./actions";
import { indexed, fileFields, revisionPair, type Row } from "./p4";
import { escape } from "./review";
import { Session, revisionUri } from "./session";

type Entry = { depot: string; before?: Row; after?: Row };
const deleted = (r: Row) => /^(delete|move\/delete|purge)$/.test(r.action);
const textFile = (r: Row) => /^(text|unicode|utf\d+)/.test(r.type);
const membership = (r: Entry) =>
  !r.before ? "Entering" : !r.after ? "Leaving" : "In both";
const replacing = new Set<string>();
const stale =
  "The shelf or pending files changed. Refresh and review the replacement again.";
const shelfFields = [...fileFields, "digest"];

function comparable({ before, after }: Entry) {
  if (before && after && deleted(before) && deleted(after)) return false;
  return [before, after].every((file) => !file || textFile(file));
}

async function savedDigest(file: Row, signal: AbortSignal) {
  if (deleted(file)) return "";
  const stat = await lstat(file.clientFile);
  const hash = createHash("sha256");
  if (stat.isSymbolicLink() && file.type.startsWith("symlink")) {
    hash.update(await readlink(file.clientFile, { encoding: "buffer" }));
  } else if (stat.isFile()) {
    for await (const bytes of createReadStream(file.clientFile, { signal }))
      hash.update(bytes);
  } else
    throw new Error("Cannot read the pending file " + file.depotFile + ".");
  return hash.digest("hex");
}

async function snapshot(
  s: Session,
  cwd: string,
  id: string,
  signal: AbortSignal,
  progress: v.Progress<{ message: string }>,
) {
  const [identity, pending, shelf, mapped] = await Promise.all([
    s.query(cwd, ["info"], { signal }),
    s.query(cwd, ["describe", "-s", id], { signal }),
    s.query(cwd, ["describe", "-S", "-s", id], { signal }),
    s.query(
      cwd,
      [
        "fstat",
        "-Ro",
        "-e",
        id,
        "-T",
        "depotFile,clientFile,haveRev,workRev,action,type,movedFile",
        "//...",
      ],
      { signal },
    ),
  ]);
  const info = identity[0],
    form = pending[0],
    shelved = shelf[0];
  if (
    !info ||
    !form ||
    !shelved ||
    form.status !== "pending" ||
    shelved.shelved === undefined
  )
    throw new Error("This pending change has no available shelf.");
  if (form.user !== info.userName || form.client !== info.clientName)
    throw new Error(
      "Open the shelf in its owning Perforce workspace to review replacement.",
    );
  const paths = new Map(mapped.map((row) => [row.depotFile, row]));
  const files = new Map<string, Entry>();
  for (const before of indexed(shelved, "depotFile", shelfFields)) {
    if (!deleted(before) && !before.digest)
      throw new Error(
        "Perforce did not return a shelf digest for " + before.depotFile + ".",
      );
    files.set(before.depotFile, { depot: before.depotFile, before });
  }
  for (const pendingFile of indexed(form, "depotFile", fileFields)) {
    const f = paths.get(pendingFile.depotFile);
    if (
      !f ||
      !f.clientFile ||
      !path.isAbsolute(f.clientFile) ||
      f.action !== pendingFile.action ||
      f.type !== pendingFile.type
    )
      throw new Error(
        "The opened file is unavailable or changed during review: " +
          pendingFile.depotFile,
      );
    const entry = files.get(f.depotFile) ?? { depot: f.depotFile };
    progress.report({ message: path.posix.basename(f.depotFile) });
    entry.after = { ...f, digest: await savedDigest(f, signal) };
    files.set(f.depotFile, entry);
  }
  const rows = [...files.values()].sort((a, b) =>
    a.depot.localeCompare(b.depot),
  );
  const key = JSON.stringify([
    info.serverAddress,
    info.serverID,
    info.clientName,
    info.userName,
    rows,
  ]);
  return { rows, key, subject: form.desc.trim().split(/\r?\n/)[0] };
}

function checkSaved(rows: Entry[]) {
  const files = new Set(
    rows.flatMap((r) =>
      r.after ? [v.Uri.file(r.after.clientFile).toString()] : [],
    ),
  );
  const dirty = v.workspace.textDocuments.find(
    (doc) => doc.isDirty && files.has(doc.uri.toString()),
  );
  if (dirty)
    throw new Error(
      "Save or discard the unsaved changes to " +
        path.basename(dirty.fileName) +
        ", then refresh this review.",
    );
}

export async function openShelfReview(
  s: Session,
  cwd: string,
  id: string,
  actions: Actions,
) {
  if (!/^[1-9]\d*$/.test(id)) throw new Error("Select a numbered shelf.");
  const media = v.Uri.joinPath(s.state.extensionUri, "media");
  const panel = v.window.createWebviewPanel(
    "p4Workbench.shelfReview",
    "Replace shelf · #" + id,
    v.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [media] },
  );
  const web = panel.webview,
    controller = new AbortController();
  const asset = (name: string) => web.asWebviewUri(v.Uri.joinPath(media, name));
  const scope = () =>
    JSON.stringify([
      s.cwd,
      s.info.clientName,
      s.info.userName,
      s.info.serverAddress,
      s.info.serverID,
    ]);
  const initialScope = scope();
  const shelfKey = JSON.stringify([initialScope, id]);
  const sub = s.changed.event(() => {
    if (scope() !== initialScope) panel.dispose();
  });
  panel.onDidDispose(() => {
    controller.abort();
    sub.dispose();
  });
  let reviewed: Awaited<ReturnType<typeof snapshot>> | undefined;
  let busy = false;
  function render() {
    const hasPending = reviewed?.rows.some((row) => row.after);
    const table = (reviewed?.rows ?? [])
      .map((r) => {
        const file = escape(r.depot);
        return `<tr><th scope="row">${comparable(r) ? `<button class="file" data-file="${file}" aria-label="Compare ${file}">${file}</button>` : file}</th>
        <td>${membership(r)}</td><td>${escape(r.before?.action || "—")}<small>${escape(r.before?.type || "")}</small></td><td>${escape(r.after?.action || "—")}<small>${escape(r.after?.type || "")}</small></td></tr>`;
      })
      .join("");
    web.html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src ${web.cspSource}; base-uri 'none'; form-action 'none'">
      <link rel="stylesheet" href="${asset("review.css")}"><title>Review shelf replacement</title></head><body><main>
      <h1>Replace shelf #${id}</h1><p>${escape(reviewed?.subject ?? "Reading shelf and saved workspace files…")}</p>
      ${
        reviewed
          ? `<p>${hasPending ? "Replace the shelved files with the saved files open in this changelist. Files marked Leaving will be removed from the shelf." : "No files are open in this changelist. To replace its shelved files, open files in this changelist and refresh."}</p>
      <div class="scroll" role="region" aria-label="Shelf file comparisons" tabindex="0"><table><thead><tr><th scope="col">File</th><th scope="col">Membership</th><th scope="col">On shelf</th><th scope="col">Pending</th></tr></thead><tbody>${table}</tbody></table></div>
      <div class="tools"><button data-action="replace" ${hasPending ? "" : "disabled"}>Replace shelved files…</button><button data-action="refresh">Refresh</button></div>`
          : ""
      }
      <p role="status" id="status"></p></main><script src="${asset("shelfReview.js")}"></script></body></html>`;
  }
  function readSnapshot() {
    return v.window.withProgress(
      {
        location: v.ProgressLocation.Notification,
        title: "Checking shelf #" + id,
        cancellable: true,
      },
      async (progress, token) => {
        const cancel = new AbortController();
        const subscription = token.onCancellationRequested(() =>
          cancel.abort(),
        );
        try {
          return await snapshot(
            s,
            cwd,
            id,
            AbortSignal.any([cancel.signal, controller.signal]),
            progress,
          );
        } finally {
          subscription.dispose();
        }
      },
    );
  }
  async function refresh() {
    if (busy) throw new Error("A shelf review operation is already running.");
    busy = true;
    try {
      reviewed = await readSnapshot();
      if (!controller.signal.aborted) render();
      return reviewed.rows;
    } finally {
      busy = false;
    }
  }
  async function diff(depot: string) {
    const r = reviewed?.rows.find((r) => r.depot === depot);
    if (!r || controller.signal.aborted) return;
    checkSaved([r]);
    const { before, after } = r;
    if (!comparable(r))
      throw new Error(
        "No text comparison is available for these file actions and types.",
      );
    const [shelved] = await s.query(cwd, ["describe", "-S", "-s", id], {
      signal: controller.signal,
    });
    const current =
      shelved &&
      indexed(shelved, "depotFile", shelfFields).find(
        (f) => f.depotFile === depot,
      );
    if (
      JSON.stringify(current) !== JSON.stringify(before) ||
      (after && (await savedDigest(after, controller.signal)) !== after.digest)
    )
      throw new Error(stale);
    const base = (f: Row, rev: string) =>
      revisionPair({ ...f, rev: rev || "0" }, true, id).before;
    let left = revisionUri(
      cwd,
      depot,
      before
        ? deleted(before)
          ? ""
          : "@=" + id
        : base(after!, after!.haveRev),
    );
    if (before?.digest)
      left = left.with({
        query: JSON.stringify({
          ...JSON.parse(left.query),
          digest: before.digest,
        }),
      });
    const right =
      after && !deleted(after)
        ? v.Uri.file(after.clientFile)
        : revisionUri(cwd, depot, after ? "" : base(before!, before!.rev));
    if (left.toString() === right.toString())
      throw new Error("Neither side contains file content.");
    return v.commands.executeCommand(
      "vscode.diff",
      left,
      right,
      path.posix.basename(depot) + " · " + membership(r) + " · #" + id,
      { preview: false },
    );
  }
  async function replace() {
    if (
      !reviewed ||
      busy ||
      replacing.has(shelfKey) ||
      controller.signal.aborted
    )
      return false;
    busy = true;
    replacing.add(shelfKey);
    try {
      if (!reviewed.rows.some((r) => r.after))
        throw new Error("No files are open in this changelist.");
      checkSaved(reviewed.rows);
      const counts = ["Entering", "Leaving", "In both"]
        .map(
          (label) =>
            label +
            ": " +
            reviewed!.rows.filter((r) => membership(r) === label).length,
        )
        .join("\n");
      if (!(await actions.confirmShelfReplacement(id, counts))) return false;
      const latest = await readSnapshot();
      if (reviewed.key !== latest.key) throw new Error(stale);
      checkSaved(latest.rows);
      if (controller.signal.aborted || scope() !== initialScope) return false;
      await actions.perform(
        cwd,
        ["shelve", "-Af", "-r", "-c", id],
        "Replace shelved files in #" + id,
      );
      panel.dispose();
      return true;
    } finally {
      replacing.delete(shelfKey);
      busy = false;
    }
  }
  web.onDidReceiveMessage(async (m) => {
    try {
      if (m?.action === "refresh") await refresh();
      else if (m?.action === "replace") await replace();
      else if (m?.action === "diff" && typeof m.depot === "string")
        await diff(m.depot);
    } catch (e) {
      if (!controller.signal.aborted)
        await web.postMessage({
          error: e instanceof Error ? e.message : String(e),
        });
    }
  });
  render();
  try {
    await refresh();
  } catch (e) {
    panel.dispose();
    throw e;
  }
  return { panel, refresh, diff, replace };
}
