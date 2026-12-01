import * as v from "vscode";
import { Session } from "./session";
import { Actions, confirm } from "./actions";
import type { Row } from "./p4";
const esc = (s: string) =>
  String(s || "").replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

export async function streamMap(s: Session, actions: Actions) {
  const cwd = await s.directory();
  if (!cwd) return;
  const rows = await s.query(cwd, ["streams"]);
  const active = s.info.clientStream;
  const byId = new Map(rows.map((r) => [r.Stream, r]));
  const children = new Map<string, Row[]>();
  for (const r of rows) {
    const key = byId.has(r.Parent) ? r.Parent : "";
    const list = children.get(key) ?? [];
    list.push(r);
    children.set(key, list);
  }
  const ordered: Row[] = [];
  function branch(r: Row): string {
    const index = ordered.push(r) - 1;
    return (
      '<li><button class="stream" data-open="' +
      index +
      '"><strong>' +
      esc(r.Name || r.Stream) +
      "</strong><small>" +
      esc(r.Stream) +
      '</small></button> <span class="state">' +
      esc(r.Type) +
      "</span>" +
      (r.Stream === active
        ? ' <span class="cl">Current workspace</span>'
        : "") +
      (children.has(r.Stream)
        ? "<ul>" + children.get(r.Stream)!.map(branch).join("") + "</ul>"
        : "") +
      "</li>"
    );
  }
  const panel = v.window.createWebviewPanel(
    "depotStudio.streamMap",
    "Stream map",
    v.ViewColumn.Active,
    {
      enableScripts: true,
      localResourceRoots: [v.Uri.joinPath(s.state.extensionUri, "media")],
    },
  );
  const asset = (file: string) =>
    panel.webview.asWebviewUri(
      v.Uri.joinPath(s.state.extensionUri, "media", file),
    );
  panel.webview.html =
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src ' +
    panel.webview.cspSource +
    "; script-src " +
    panel.webview.cspSource +
    ';"><link rel="stylesheet" href="' +
    asset("review.css") +
    '"></head><body><main><header><div class="mast"><span class="mark" aria-hidden="true">◈</span> Depot Studio / Streams</div><h1>Stream map</h1><p class="meta">' +
    rows.length +
    " streams · " +
    esc(s.info.clientName) +
    '</p></header><section><label for="stream-filter">Find a stream</label> <input type="search" id="stream-filter" placeholder="Name, path or type"><p id="count" role="status"></p><ul class="graph">' +
    (children.get("") || []).map(branch).join("") +
    "</ul>" +
    (!rows.length ? "<p>No visible streams.</p>" : "") +
    '</section></main><script src="' +
    asset("streams.js") +
    '"></script></body></html>';
  panel.webview.onDidReceiveMessage(async (m) => {
    const row = Number.isInteger(m?.index) ? ordered[m.index] : undefined;
    if (!row) return;
    try {
      const which = await v.window.showQuickPick(
        [
          "Inspect stream specification",
          "Switch workspace to stream",
          "Merge from stream into workspace",
        ],
        { title: row.Stream },
      );
      if (!which) return;
      if (which.startsWith("Inspect")) {
        const content = await s.raw(cwd, ["stream", "-o", row.Stream]);
        await v.window.showTextDocument(
          await v.workspace.openTextDocument({
            content,
            language: "plaintext",
          }),
        );
        return;
      }
      if (
        s.cwd !== cwd ||
        (await s.query(cwd, ["info"]))[0]?.clientStream !== active
      )
        throw new Error("The active workspace changed. Reopen the stream map.");
      if (
        v.workspace.textDocuments.some(
          (d) => d.isDirty && d.uri.scheme === "file",
        )
      )
        throw new Error("Save open workspace files first.");
      if (which.startsWith("Switch")) {
        if (row.Stream === active) return;
        if (
          await confirm(
            "Switch " + s.info.clientName + " to " + row.Stream + "?",
            "Perforce will change the client view and sync workspace files.",
          )
        ) {
          await actions.perform(cwd, ["switch", row.Stream], "Switch stream");
          await s.connect(cwd);
          panel.dispose();
        }
        return;
      }
      const args = ["--from", row.Stream];
      const preview = await s.raw(cwd, ["merge", "-n", ...args]);
      if (await confirm("Merge into " + active + "?", preview))
        await actions.perform(cwd, ["merge", ...args], "Open stream merge");
    } catch (e) {
      s.report(e);
    }
  });
}
