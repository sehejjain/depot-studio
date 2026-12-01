import * as path from "node:path";
import * as v from "vscode";
import { escape, review } from "./review";
import { Session, revisionData, revisionUri } from "./session";
import type { Row } from "./p4";

// In tagged "integrated" output, toFile is the queried file even for "branch into".
function partnerIsSource(how: string) {
  if (how.endsWith(" from") || how === "ignored" || how === "undid")
    return true;
  if (how.endsWith(" into") || how.endsWith(" by")) return false;
}

function revisions(start: string, end: string) {
  const last = /^#([1-9]\d*)$/.exec(end)?.[1];
  if (!last) return end || "Unavailable";
  // Perforce records an exclusive lower bound and an inclusive upper bound.
  const first = start === "#none" ? 1 : Number(start?.slice(1)) + 1;
  return first > 0 && first < Number(last)
    ? "revs " + first + "–" + last
    : "rev " + last;
}

async function compare(s: Session, cwd: string, row: Row) {
  const incoming = partnerIsSource(row.how);
  if (incoming === undefined)
    throw new Error("This integration has no known comparison direction.");
  const here = revisionUri(cwd, row.toFile, row.endToRev);
  const partner = revisionUri(cwd, row.fromFile, row.endFromRev);
  let [left, right] = incoming ? [partner, here] : [here, partner];
  const spec = (uri: v.Uri) => {
    const { depot, version } = revisionData(uri);
    if (!version.startsWith("#"))
      throw new Error("A recorded endpoint has no submitted revision.");
    return depot + version;
  };
  const files = await s.query(cwd, ["files", spec(left), spec(right)]);
  const fileAt = (uri: v.Uri) =>
    files.find((f) => f.depotFile + "#" + f.rev === spec(uri));
  const from = fileAt(left),
    to = fileAt(right);
  if (!from || !to)
    throw new Error("A recorded revision is unavailable in this workspace.");
  const deleted = (f: Row) => /^(delete|move\/delete)$/.test(f.action);
  if (deleted(from) && deleted(to)) {
    // Two deleted endpoints contain no text. Show the change that removed the target.
    const previous = Number(to.rev) - 1;
    if (previous < 1) throw new Error("Both recorded revisions were deleted.");
    left = revisionUri(cwd, to.depotFile, "#" + previous);
    const [before] = await s.query(cwd, ["files", spec(left)]);
    if (!before || deleted(before))
      throw new Error("The target has no available content before deletion.");
    files.push(before);
  }
  for (const uri of [left, right]) {
    const f = fileAt(uri)!;
    if (f.action === "purge" || f.action === "archive")
      throw new Error(
        "Content for " +
          spec(uri) +
          " is " +
          (f.action === "purge" ? "purged." : "archived."),
      );
    if (!deleted(f) && !/^(text|unicode|utf\d+|symlink)/.test(f.type))
      throw new Error(
        "This integration contains a binary revision. Open the revision graph in P4V to inspect it.",
      );
  }
  const leftSpec = spec(left);
  const rightSpec = spec(right);
  const sameName =
    revisionData(left).depot !== revisionData(right).depot &&
    path.posix.basename(revisionData(left).depot) ===
      path.posix.basename(revisionData(right).depot);
  await v.commands.executeCommand(
    "vscode.diff",
    left,
    right,
    (sameName ? leftSpec : path.posix.basename(leftSpec)) +
      " → " +
      (sameName ? rightSpec : path.posix.basename(rightSpec)) +
      " · #" +
      row.change,
    { preview: false },
  );
}

export async function openIntegrationHistory(
  s: Session,
  cwd: string,
  depot: string,
) {
  revisionData(revisionUri(cwd, depot, ""));
  const connection = s.cwd,
    info = s.info;
  const switched = () =>
    s.cwd !== connection ||
    ["clientName", "userName", "serverAddress", "serverID"].some(
      (k) => s.info[k] !== info[k],
    );
  const chunk = 100;
  let limit = chunk;
  let rows = await s.query(cwd, ["integrated", "-m", String(limit + 1), depot]);
  if (switched())
    throw new Error(
      "The Perforce connection changed. Reopen this file's integration history.",
    );
  const media = v.Uri.joinPath(s.state.extensionUri, "media");
  const panel = v.window.createWebviewPanel(
    "p4Workbench.integrations",
    "Integrations · " + path.posix.basename(depot),
    v.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [media] },
  );
  const web = panel.webview;
  const asset = (name: string) => web.asWebviewUri(v.Uri.joinPath(media, name));
  let generation = 0,
    disposed = false,
    loading = false;
  const render = (firstNew?: number) => {
    generation++;
    const buttons = rows
      .slice(0, limit)
      .map((row, index) => {
        const action = /^delete /.test(row.how)
          ? "Inspect deletion"
          : "Compare revisions";
        const supported =
          partnerIsSource(row.how) !== undefined &&
          [row.endToRev, row.endFromRev].every((rev) =>
            /^#[1-9]\d*$/.test(rev),
          );
        const partner = escape(row.fromFile);
        return `<tr><th scope="row">${escape(row.how)}</th>
        <td>${escape(revisions(row.startToRev, row.endToRev))}</td>
        <td>${partner}<small>${escape(revisions(row.startFromRev, row.endFromRev))}</small></td>
        <td>${/^[1-9]\d*$/.test(row.change) ? `<button class="file" type="button" data-change="${index}" aria-label="Open changelist #${escape(row.change)}">#${escape(row.change)}</button>` : "Unavailable"}</td><td>${
          supported
            ? `<button type="button" data-record="${index}" aria-label="${action} for ${partner} in #${escape(row.change)}">${action}</button>`
            : "Comparison unavailable"
        }</td></tr>`;
      })
      .join("");
    web.html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
      <meta name="viewport" content="width=device-width,initial-scale=1">
      <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src ${web.cspSource}; form-action 'none'; base-uri 'none'">
      <link rel="stylesheet" href="${asset("review.css")}"><title>File integration history</title></head>
      <body data-generation="${generation}" ${firstNew === undefined ? "" : `data-first-new="${firstNew}"`}><main><h1>Integration history</h1><p class="meta">${escape(depot)}</p>
      ${
        rows.length
          ? `<div class="scroll" tabindex="0" role="region" aria-label="File integration records"><table>
        <thead><tr><th scope="col">Relationship</th><th scope="col">This file</th><th scope="col">Partner file</th>
        <th scope="col">Change</th><th scope="col">Diff</th></tr></thead><tbody>${buttons}</tbody></table></div>`
          : "<p>No submitted integrations were recorded for this file.</p>"
      }
      ${rows.length > limit ? '<button type="button" id="older">Load older integrations</button>' : ""}
      <p id="status" role="status"></p></main><script src="${asset("integrations.js")}"></script></body></html>`;
  };
  const recordAt = (index: number) =>
    !disposed &&
    Number.isSafeInteger(index) &&
    index >= 0 &&
    index < Math.min(rows.length, limit)
      ? rows[index]
      : undefined;
  const compareRecord = (index: number) => {
    const row = recordAt(index);
    if (row) return compare(s, cwd, row);
  };
  const openChange = (index: number) => {
    const row = recordAt(index);
    if (row && /^[1-9]\d*$/.test(row.change))
      return review(s, cwd, row.change, "submitted");
  };
  const sub = s.changed.event(() => {
    if (switched()) panel.dispose();
  });
  const controller = new AbortController();
  panel.onDidDispose(() => {
    disposed = true;
    controller.abort();
    sub.dispose();
  });
  web.onDidReceiveMessage(async (message) => {
    if (message?.generation !== generation || disposed) return;
    try {
      if (message.action === "compare") await compareRecord(message.index);
      else if (message.action === "change") await openChange(message.index);
      else if (message.action === "older" && !loading && rows.length > limit) {
        loading = true;
        try {
          const next = limit + chunk;
          const result = await s.query(
            cwd,
            ["integrated", "-m", String(next + 1), depot],
            { signal: controller.signal },
          );
          if (disposed) return;
          const firstNew = limit;
          rows = result;
          limit = next;
          render(firstNew);
        } finally {
          loading = false;
        }
      }
    } catch (error) {
      if (!disposed)
        await web.postMessage({
          error: error instanceof Error ? error.message : String(error),
        });
    }
  });
  render();
  return { panel, compareRecord, openChange };
}
