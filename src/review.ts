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

const otherClient =
  "Open this changelist in its owning client, or review its shelf.";

function mappedFile(depot: string, r?: Row, owner?: string) {
  if (!r?.path || r.unmap !== undefined)
    throw new Error(
      "This depot file is outside the current client mapping: " + depot,
    );
  if (owner && !r.clientFile?.startsWith("//" + owner + "/"))
    throw new Error(otherClient);
  return v.Uri.file(r.path);
}

async function checkPendingClient(s: Session, cwd: string, client: string) {
  const current = cwd === s.cwd ? s.info : (await s.query(cwd, ["info"]))[0];
  if (client !== current?.clientName) throw new Error(otherClient);
}

function usesWorkingFile(mode: Mode, file: Row) {
  return mode === "pending" && !/delete/.test(file.action);
}

function revisionSides(
  cwd: string,
  id: string,
  mode: Mode,
  file: Row,
  working?: v.Uri,
) {
  const depot = file.depotFile;
  const pair = revisionPair(file, mode !== "submitted", id);
  return [
    revisionUri(cwd, depot, pair.before),
    working ??
      revisionUri(cwd, depot, mode === "shelved" ? "@=" + id : pair.after),
  ] as const;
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
  if (mode === "pending" && !localShelf)
    await checkPendingClient(s, cwd, client);
  if (localShelf || usesWorkingFile(mode, file)) {
    const working = mappedFile(
      depot,
      (await s.query(cwd, ["where", depot])).at(-1),
      localShelf ? undefined : client,
    );
    if (localShelf)
      return [revisionUri(cwd, depot, "@=" + id), working] as const;
    return revisionSides(cwd, id, mode, file, working);
  }
  return revisionSides(cwd, id, mode, file);
}

export async function openChangeDiff(
  s: Session,
  cwd: string,
  id: string,
  requested: Mode = "submitted",
  data?: Awaited<ReturnType<typeof reviewData>>,
) {
  const generation = s.generation;
  const { details, files, mode } =
    data ?? (await reviewData(s, cwd, id, requested));
  if (!files.length) {
    void v.window.showInformationMessage(
      "This changelist has no file changes.",
    );
    return;
  }
  const mappings = new Map<string, Row>();
  if (mode === "pending") {
    await checkPendingClient(s, cwd, details.client);
    const depots = files
      .filter((file) => usesWorkingFile(mode, file))
      .map((file) => file.depotFile);
    if (
      depots.some((depot) => !depot.startsWith("//") || /[\r\n\0]/.test(depot))
    )
      throw new Error("The changelist contains an invalid depot file path.");
    // Bound each tagged response even when the changelist spans many directories.
    const batchSize = 256;
    for (
      let start = 0;
      start < depots.length && generation === s.generation;
      start += batchSize
    ) {
      const rows = await s.query(cwd, ["-x", "-", "where"], {
        input: depots.slice(start, start + batchSize).join("\n") + "\n",
      });
      // An override can emit an unmap and a mapping for the same depot file.
      for (const row of rows) mappings.set(row.depotFile, row);
    }
  }
  if (generation !== s.generation)
    throw new Error(
      "The Perforce workspace changed. Open the comparison again.",
    );
  const changes = files.map((file) => {
    const depot = file.depotFile;
    const working = usesWorkingFile(mode, file)
      ? mappedFile(depot, mappings.get(depot), details.client)
      : undefined;
    const [left, right] = revisionSides(cwd, id, mode, file, working);
    return [v.Uri.file(depot), left, right];
  });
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
