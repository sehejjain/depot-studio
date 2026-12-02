import * as v from "vscode";
import type { Row } from "./p4";
import { openChangeDiff, type Mode } from "./review";
import { Session } from "./session";

type Search = {
  mode: Mode | "number";
  author: string;
  path: string;
  number: string;
};
const pages = new WeakMap<Session, v.WebviewPanel>();
const initial: Search = { mode: "submitted", author: "", path: "", number: "" };
const pageSize = 100;

function filters(input: unknown): Search {
  if (!input || typeof input !== "object") throw new Error("Invalid search.");
  const value = input as Record<string, unknown>;
  const query = { ...initial };
  for (const key of ["author", "path", "number"] as const) {
    const field = value[key];
    if (typeof field !== "string" || /[\r\n\0]/.test(field))
      throw new Error("Invalid search field.");
    query[key] = field.trim();
  }
  if (
    !["submitted", "pending", "shelved", "number"].includes(String(value.mode))
  )
    throw new Error("Choose a changelist scope.");
  query.mode = value.mode as Search["mode"];
  if (query.mode === "number") {
    query.number = query.number.replace(/^#/, "");
    if (!/^[1-9]\d*$/.test(query.number))
      throw new Error("Enter a positive changelist number.");
  }
  if (
    query.mode === "submitted" &&
    (query.author.startsWith("-") ||
      (query.path && !query.path.startsWith("//")))
  )
    throw new Error(
      "Enter a username and a depot path beginning with //, or leave either field empty.",
    );
  return query;
}

function searchArgs(query: Search, info: Row, limit: number) {
  if (query.mode === "number") return ["describe", "-s", query.number];
  const args = ["changes", "-l", "-s", query.mode, "-m", String(limit + 1)];
  if (query.mode === "pending")
    args.push("-u", info.userName, "-c", info.clientName);
  if (query.mode === "submitted") {
    if (query.author) args.push("-u", query.author);
    if (query.path) args.push(query.path);
    else if (!query.author) args.push("//" + info.clientName + "/...");
  }
  return args;
}

type Result = {
  id: string;
  hasShelf: boolean;
  mode: Mode;
  desc: string;
  author: string;
  client: string;
  time: string;
};

export async function searchChanges(
  s: Session,
  unshelve: (id: string) => Promise<void>,
) {
  const cwd = await s.directory();
  if (!cwd) return;
  const existing = pages.get(s);
  if (existing) {
    existing.reveal();
    return existing;
  }

  const info = s.info;
  const connectionId = s.connectionId;
  const media = v.Uri.joinPath(s.state.extensionUri, "media");
  const panel = v.window.createWebviewPanel(
    "p4Workbench.changeSearch",
    "Find Changelists",
    v.ViewColumn.Active,
    {
      enableScripts: true,
      localResourceRoots: [media],
    },
  );
  pages.set(s, panel);
  const connection = s.changed.event(() => {
    if (s.connectionId !== connectionId) panel.dispose();
  });

  let query = initial,
    limit = pageSize,
    rows: Result[] = [];
  let more = false,
    error = "",
    started = false;
  let request: AbortController | undefined;
  const post = () =>
    panel.webview.postMessage({
      rows,
      more,
      error,
      query,
      workspace: info.clientName,
      loading: !!request,
    });
  async function load(next: Search, count: number) {
    request?.abort();
    const current = new AbortController();
    request = current;
    if (count === pageSize) rows = [];
    query = next;
    limit = count;
    more = false;
    error = "";
    void post();
    try {
      const found = await s.query(cwd, searchArgs(next, info, count), {
        signal: current.signal,
      });
      if (current.signal.aborted) return;
      rows = found
        .slice(0, count)
        .filter((r) => /^[1-9]\d*$/.test(r.change))
        .map((r) => ({
          id: r.change,
          hasShelf: next.mode === "shelved" || r.shelved !== undefined,
          desc: (r.desc || "").trim(),
          author: r.user,
          client: r.client,
          time: r.time,
          mode:
            next.mode !== "number"
              ? next.mode
              : r.status === "submitted"
                ? "submitted"
                : r.shelved !== undefined && r.client !== info.clientName
                  ? "shelved"
                  : "pending",
        }));
      more = next.mode !== "number" && found.length > count;
    } catch (reason) {
      if (!current.signal.aborted) {
        error = reason instanceof Error ? reason.message : String(reason);
        more = count > pageSize;
        if (more) limit -= pageSize;
      }
    } finally {
      if (!current.signal.aborted) {
        request = undefined;
        void post();
      }
    }
  }

  panel.webview.onDidReceiveMessage(async (message) => {
    if (!message || typeof message !== "object") return;
    try {
      if (message.action === "ready") {
        if (started) await post();
        else {
          started = true;
          await load(initial, pageSize);
        }
      } else if (message.action === "search") {
        await load(filters(message.query), pageSize);
      } else if (message.action === "more" && more && !request) {
        await load(query, limit + pageSize);
      } else if (message.action === "open") {
        const row = rows.find((row) => row.id === message.id);
        if (row) await openChangeDiff(s, cwd, row.id, row.mode);
      } else if (
        message.action === "unshelve" &&
        !request &&
        connectionId === s.connectionId
      ) {
        const row = rows.find((r) => r.id === message.id && r.hasShelf);
        if (row) await unshelve(row.id);
      }
    } catch (reason) {
      if (pages.get(s) !== panel) return;
      error = reason instanceof Error ? reason.message : String(reason);
      void post();
    }
  });
  panel.onDidDispose(() => {
    request?.abort();
    connection.dispose();
    pages.delete(s);
  });

  const asset = (name: string) =>
    panel.webview.asWebviewUri(v.Uri.joinPath(media, name));
  const csp = panel.webview.cspSource;
  panel.webview.html = `<!doctype html><html lang="en"><head>
    <meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${csp}; script-src ${csp}; form-action 'none'; base-uri 'none'">
    <link rel="stylesheet" href="${asset("review.css")}"><link rel="stylesheet" href="${asset("changeSearch.css")}">
    <title>Find Changelists</title></head><body><main>
    <h1 id="title">Find changelists</h1>
    <form id="query" aria-labelledby="title">
      <fieldset><legend>Search in</legend><div class="scopes">
        <label><input type="radio" name="mode" value="submitted" checked>Submitted</label>
        <label><input type="radio" name="mode" value="pending">My pending</label>
        <label><input type="radio" name="mode" value="shelved">Visible shelves</label>
        <label><input type="radio" name="mode" value="number">By number</label>
      </div></fieldset>
      <div class="criteria">
        <div id="submittedFields" class="fields">
          <div><label for="author">Author</label><input id="author" placeholder="Any author" spellcheck="false"></div>
          <div><label for="path">Depot path</label><input id="path" placeholder="Current workspace view" spellcheck="false"></div>
        </div>
        <div id="numberField" hidden><label for="number">Changelist number</label><input id="number" placeholder="#1234567" spellcheck="false"></div>
        <button id="search" type="submit">Search</button>
      </div>
    </form>
    <section aria-labelledby="resultsTitle">
      <div class="results-head"><div><h2 id="resultsTitle">Results</h2><div id="scope"></div></div>
      <div><label for="filter">Filter loaded results</label><input id="filter" type="search" placeholder="Number, author or description"></div></div>
      <p id="status" role="status"></p><p id="error" role="alert"></p>
      <ol id="results"></ol><button type="button" id="more" hidden>Load older changes</button>
    </section></main><script src="${asset("changeSearch.js")}"></script></body></html>`;
  return panel;
}
