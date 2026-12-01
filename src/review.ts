import * as v from "vscode";
import * as path from "node:path";
import { Session, revisionUri, firstLine } from "./session";
import { indexed, fileFields, revisionPair, type Row } from "./p4";

export const escape = (s: string) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );
export type Mode = "submitted" | "pending" | "shelved";
export async function reviewData(
  s: Session,
  cwd: string,
  id: string,
  mode: Mode,
) {
  if (!/^[1-9]\d*$/.test(id) && id !== "default")
    throw new Error("Enter a numbered changelist.");
  const [details] =
    id === "default"
      ? [
          {
            desc: "Default changelist",
            user: s.info.userName,
            client: s.info.clientName,
            status: "pending",
          } as Row,
        ]
      : await s.query(cwd, [
          "describe",
          "-s",
          ...(mode === "shelved" ? ["-S"] : []),
          id,
        ]);
  if (!details) throw new Error("Changelist unavailable.");
  if (mode !== "shelved")
    mode = details.status === "submitted" ? "submitted" : "pending";
  const files =
    id === "default"
      ? await s.query(cwd, ["opened", "-c", "default"])
      : indexed(details, "depotFile", fileFields);
  return { details, files, mode };
}

async function localFile(s: Session, cwd: string, depot: string) {
  const where = await s.query(cwd, ["where", depot]);
  const r = where.at(-1);
  if (!r?.path || r.unmap !== undefined)
    throw new Error("This depot file is outside the current client mapping.");
  return v.Uri.file(r.path);
}

export async function sides(
  s: Session,
  cwd: string,
  id: string,
  mode: Mode,
  file: Row,
  client: string,
  localShelf = false,
) {
  const depot = file.depotFile;
  if (localShelf)
    return [
      revisionUri(cwd, depot, "@=" + id),
      await localFile(s, cwd, depot),
    ] as const;
  const pair = revisionPair(file, mode !== "submitted", id);
  if (
    mode === "pending" &&
    client !==
      (cwd === s.cwd
        ? s.info.clientName
        : (await s.query(cwd, ["info"]))[0].clientName)
  )
    throw new Error(
      "Open this changelist in its owning client, or review its shelf.",
    );
  const after =
    mode === "pending" && !/delete/.test(file.action)
      ? await localFile(s, cwd, depot)
      : revisionUri(cwd, depot, mode === "shelved" ? "@=" + id : pair.after);
  return [revisionUri(cwd, depot, pair.before), after] as const;
}

export async function openChangeDiff(
  s: Session,
  cwd: string,
  id: string,
  requested: Mode = "submitted",
  data?: Awaited<ReturnType<typeof reviewData>>,
) {
  const { details, files, mode } =
    data ?? (await reviewData(s, cwd, id, requested));
  if (!files.length) {
    void v.window.showInformationMessage(
      "This changelist has no file changes.",
    );
    return;
  }
  const changes = [];
  for (const file of files) {
    const [left, right] = await sides(s, cwd, id, mode, file, details.client);
    changes.push([v.Uri.file(file.depotFile), left, right]);
  }
  await v.commands.executeCommand(
    "vscode.changes",
    id === "default" ? "Default changelist" : "#" + id,
    changes,
  );
}

export async function openFileDiff(
  s: Session,
  cwd: string,
  id: string,
  mode: Mode,
  file: Row,
  client: string,
  local = false,
) {
  const [left, right] = await sides(s, cwd, id, mode, file, client, local);
  const change = id === "default" ? "Default changelist" : "#" + id;
  await v.commands.executeCommand(
    "vscode.diff",
    left,
    right,
    path.posix.basename(file.depotFile) +
      " · " +
      (mode === "shelved" ? "Shelf " : "") +
      change +
      (local ? " ↔ working" : ""),
  );
}

export async function review(
  s: Session,
  cwd: string,
  id: string,
  requested: Mode = "submitted",
) {
  const data = await reviewData(s, cwd, id, requested);
  const { details: d, files, mode } = data;
  const name = id === "default" ? "Default changelist" : "#" + id;
  const resources = v.Uri.joinPath(s.state.extensionUri, "media");
  const panel = v.window.createWebviewPanel(
    "p4Workbench.review",
    name,
    v.ViewColumn.Active,
    { enableScripts: true, localResourceRoots: [resources] },
  );
  const css = panel.webview.asWebviewUri(
    v.Uri.joinPath(resources, "review.css"),
  );
  const js = panel.webview.asWebviewUri(v.Uri.joinPath(resources, "review.js"));
  const date = d.time ? new Date(Number(d.time) * 1000).toLocaleString() : "";
  const subject = firstLine(d.desc) || name;
  const body = d.desc.trim().split(/\r?\n/).slice(1).join("\n").trim();
  const actionCounts = { added: 0, edited: 0, deleted: 0 };
  const rows = files
    .map((f, i) => {
      const actionClass = /add|branch|import/.test(f.action)
        ? "added"
        : /delete/.test(f.action)
          ? "deleted"
          : "edited";
      actionCounts[actionClass]++;
      return (
        '<tr data-kind="' +
        actionClass +
        '" data-path="' +
        escape(f.depotFile) +
        '"><th scope="row"><button class="file" data-open="' +
        i +
        '">' +
        escape(path.posix.basename(f.depotFile)) +
        "</button><small>" +
        escape(path.posix.dirname(f.depotFile)) +
        '</small></th><td><span class="action ' +
        actionClass +
        '">' +
        escape(f.action) +
        '</span></td><td class="num">' +
        escape(f.rev ? "#" + f.rev : "—") +
        '</td><td class="num">' +
        (f.fileSize ? Number(f.fileSize).toLocaleString() + " B" : "—") +
        "</td>" +
        (mode === "shelved"
          ? '<td><button data-local="' + i + '">Diff working</button></td>'
          : "") +
        "</tr>"
      );
    })
    .join("");
  const filterButtons = Object.entries(actionCounts)
    .filter(([, n]) => n)
    .map(
      ([kind, n]) =>
        '<button class="kind ' +
        kind +
        '" data-kind="' +
        kind +
        '" aria-pressed="false">' +
        n +
        " " +
        kind +
        "</button>",
    )
    .join("");
  const jobs = indexed(d, "job", ["job", "jobstat"]);
  const copyUrl = Boolean(
    v.workspace
      .getConfiguration("p4Workbench", v.Uri.file(cwd))
      .get<string>("codeReviewUrl"),
  );
  const button = (action: string, label: string) =>
    '<button data-action="' + action + '">' + label + "</button>";
  panel.webview.html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' +
    panel.webview.cspSource +
    "; script-src " +
    panel.webview.cspSource +
    ';"><link rel="stylesheet" href="' +
    css +
    '"></head><body><main><header><div class="mast"><span class="mark" aria-hidden="true">◈</span> P4 Workbench <span class="slash">/</span> Change review</div><div class="identity"><span class="cl">' +
    escape(name) +
    '</span><span class="state">' +
    mode +
    "</span></div><h1>" +
    escape(subject) +
    '</h1><p class="meta">' +
    [d.user, d.client, date]
      .filter(Boolean)
      .map(escape)
      .join(" <span>·</span> ") +
    "</p>" +
    (body ? '<p class="body">' + escape(body) + "</p>" : "") +
    '<div class="tools">' +
    (files.length ? button("all", "Open multi-file diff") : "") +
    (d.shelved !== undefined && mode !== "shelved"
      ? button("shelf", "View shelf")
      : "") +
    button("copy", "Copy change number") +
    (copyUrl ? button("url", "Copy review URL") : "") +
    '</div></header><section aria-labelledby="files"><div class="section-title"><h2 id="files">Changed files <span>' +
    files.length +
    '</span></h2><input id="filter" type="search" placeholder="Filter by path or action" aria-label="Filter changed files"></div><div class="kinds" role="group" aria-label="Filter by change type">' +
    filterButtons +
    '</div><p id="count" role="status"></p><div class="scroll" tabindex="0" role="region" aria-label="Changed files table"><table><thead><tr><th scope="col">File</th><th scope="col">Action</th><th scope="col" class="num">Revision</th><th scope="col" class="num">Size</th>' +
    (mode === "shelved" ? '<th scope="col">Workspace</th>' : "") +
    "</tr></thead><tbody>" +
    rows +
    "</tbody></table></div>" +
    (!files.length ? "<p>This changelist has no file revisions.</p>" : "") +
    "</section>" +
    (jobs.length
      ? "<section><h2>Linked jobs</h2>" +
        jobs
          .map(
            (j) => "<p>" + escape(j.job) + " · " + escape(j.jobstat) + "</p>",
          )
          .join("") +
        "</section>"
      : "") +
    '</main><script src="' +
    js +
    '"></script></body></html>';
  panel.webview.onDidReceiveMessage(async (m) => {
    try {
      if (m?.action === "copy") {
        await v.env.clipboard.writeText(id);
        return;
      }
      if (m?.action === "url" && copyUrl) {
        const base = new URL(
          v.workspace
            .getConfiguration("p4Workbench", v.Uri.file(cwd))
            .get<string>("codeReviewUrl")!,
        );
        if (!["https:", "http:"].includes(base.protocol))
          throw new Error("Use an HTTP or HTTPS review server URL.");
        await v.env.clipboard.writeText(
          base.toString().replace(/\/$/, "") + "/changes/" + id,
        );
        return;
      }
      if (m?.action === "shelf" && d.shelved !== undefined) {
        await review(s, cwd, id, "shelved");
        return;
      }
      if (m?.action === "all" && files.length) {
        await openChangeDiff(s, cwd, id, mode, data);
        return;
      }
      if (
        !["open", "local"].includes(m?.action) ||
        !Number.isInteger(m.index) ||
        !files[m.index] ||
        (m.action === "local" && mode !== "shelved")
      )
        return;
      await openFileDiff(
        s,
        cwd,
        id,
        mode,
        files[m.index],
        d.client,
        m.action === "local",
      );
    } catch (e) {
      s.report(e);
    }
  });
  return panel;
}
