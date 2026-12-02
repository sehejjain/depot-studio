import * as v from "vscode";
import * as path from "node:path";
import { realpath, stat } from "node:fs/promises";
import { Session } from "./session";
import { localSpec, type Row } from "./p4";

type Mode =
  | "authenticated"
  | "unrestricted"
  | "missing"
  | "expired"
  | "unreachable"
  | "noClient"
  | "unknown";
export type ConnectionState = {
  cwd: string;
  mode: Mode;
  port: string;
  user: string;
  client: string;
  expiresAt?: number;
};
type Probe = {
  state: ConnectionState;
  info?: Row;
  endpoint: string;
  fingerprint: string;
};

const labels: Record<Mode, string> = {
  authenticated: "Signed in",
  unrestricted: "No ticket required",
  missing: "Sign in required",
  expired: "Ticket expired",
  unreachable: "Unreachable",
  noClient: "Client unavailable",
  unknown: "Authentication unavailable",
};
const authRequired = (mode: Mode) => mode === "missing" || mode === "expired";
const timeout = { timeout: 5000 };
const displayPort = (value: string) =>
  /^rsh:/i.test(value) ? "rsh (local transport)" : value;

async function setting(s: Session, cwd: string, name: string) {
  const result = await s.raw(cwd, ["set", "-q", name], timeout).catch(() => "");
  const line = result.trimEnd().split(/\r?\n/)[0];
  return line.startsWith(name + "=") ? line.slice(name.length + 1) : "";
}

async function examine(s: Session, cwd: string, known?: Row): Promise<Probe> {
  const [info, endpoint] = await Promise.all([
    known
      ? Promise.resolve(known)
      : s
          .query(cwd, ["info"], timeout)
          .then((r) => r[0])
          .catch(() => undefined),
    setting(s, cwd, "P4PORT"),
  ]);
  const [user, client] = info
    ? [info.userName, info.clientName]
    : await Promise.all([
        setting(s, cwd, "P4USER"),
        setting(s, cwd, "P4CLIENT"),
      ]);
  const port = endpoint || info?.serverAddress || "perforce:1666";
  const state: ConnectionState = {
    cwd,
    port: displayPort(port),
    user: user || "unknown user",
    client: client || "unknown client",
    mode: "unreachable",
  };
  const fingerprint = JSON.stringify([
    s.exe,
    endpoint,
    info?.serverAddress,
    info?.serverID,
    info?.serverRoot,
    user,
    client,
    info?.clientRoot,
  ]);
  if (info) {
    try {
      const [login] = await s.query(cwd, ["login", "-s"], timeout);
      if (!login?.User) state.mode = "unknown";
      else if (login.AuthedBy || login.TicketExpiration !== undefined) {
        state.mode = "authenticated";
        const seconds = Number(login.TicketExpiration);
        if (
          login.TicketExpiration !== undefined &&
          Number.isFinite(seconds) &&
          seconds >= 0
        )
          state.expiresAt = Date.now() + seconds * 1000;
      } else state.mode = "unrestricted";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/session (?:has )?expired|ticket (?:has )?expired/i.test(message))
        state.mode = "expired";
      else if (
        /P4PASSWD.*invalid or unset|not logged in|please log\s?in|authentication ticket.*required/i.test(
          message,
        )
      )
        state.mode = "missing";
      else if (
        /connect to server failed|TCP connect|network receive/i.test(message)
      )
        state.mode = "unreachable";
      else state.mode = "unknown";
    }
    if (!info.clientRoot && !authRequired(state.mode)) state.mode = "noClient";
  }
  return { state, info, endpoint, fingerprint };
}

async function containsDirectory(s: Session, dir: string, p: Probe) {
  const info = p.info;
  if (!info?.clientRoot || !info.clientName || info.clientName === "*unknown*")
    return false;
  const all = path.join(localSpec(dir), "...");
  let exactRoot = false;
  if (info.clientRoot.toLowerCase() !== "null") {
    const [root, actual] = await Promise.all([
      realpath(info.clientRoot),
      realpath(dir),
    ]);
    const rel = path.relative(root, actual);
    if (path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep))
      return false;
    exactRoot = !rel;
  }
  if (exactRoot) return true;
  const mappings = await s.query(dir, ["where", all], timeout).catch(() => []);
  return mappings.some((row) => row.unmap === undefined && !!row.path);
}
async function hasWorkspaceConfig(s: Session, dir: string) {
  const root = v.workspace.getWorkspaceFolder(v.Uri.file(dir))?.uri.fsPath;
  const name = await setting(s, dir, "P4CONFIG");
  if (!root || !name || path.basename(name) !== name) return false;
  for (let candidate = dir; ; candidate = path.dirname(candidate)) {
    if (
      (await stat(path.join(candidate, name)).catch(() => undefined))?.isFile()
    )
      return true;
    if (
      path.relative(root, candidate) === "" ||
      path.dirname(candidate) === candidate
    )
      return false;
  }
}

export class Connection implements v.Disposable {
  state?: ConnectionState;
  private version = 0;
  private timer?: NodeJS.Timeout;
  private disposed = false;
  private signingIn = false;
  private adopting?: Probe;
  private lastCheck = 0;
  private readonly subscriptions: v.Disposable[];
  constructor(
    private s: Session,
    private item: v.StatusBarItem,
  ) {
    item.command = "p4Workbench.connectionStatus";
    item.name = "P4 Workbench connection";
    this.subscriptions = [
      s.connectionChanged.event(({ cwd, info }) => {
        if (info && this.adopting?.info === info) {
          this.version++;
          this.update(this.adopting);
        } else void this.refresh(cwd, info);
      }),
      v.workspace.onDidGrantWorkspaceTrust(() => {
        void this.discover();
      }),
      v.window.onDidChangeWindowState(({ focused }) => {
        if (focused && this.state && Date.now() - this.lastCheck > 10000)
          void this.refresh();
      }),
    ];
  }
  dispose() {
    this.disposed = true;
    this.version++;
    clearTimeout(this.timer);
    this.subscriptions.forEach((sub) => sub.dispose());
    this.s.connectionChanged.dispose();
  }
  private update(p: Probe) {
    if (this.disposed) return;
    clearTimeout(this.timer);
    const previous = this.state,
      state = p.state;
    // Servers can briefly report a missing ticket while its known lifetime
    // runs out, before returning the explicit session-expired error.
    if (
      state.mode === "missing" &&
      previous?.expiresAt &&
      previous.cwd === state.cwd &&
      previous.port === state.port &&
      previous.user === state.user &&
      previous.client === state.client &&
      previous.expiresAt <= Date.now() + 1000
    )
      state.mode = "expired";
    this.state = state;
    this.lastCheck = Date.now();
    const label = labels[state.mode];
    const icon = authRequired(state.mode)
      ? "key"
      : state.mode === "unreachable"
        ? "debug-disconnect"
        : "server";
    this.item.text =
      "$(" +
      icon +
      ") " +
      state.user +
      "@" +
      state.client +
      " · " +
      state.port +
      " · " +
      label;
    this.item.tooltip = [
      label,
      "Port " + state.port,
      "User " + state.user,
      "Client " + state.client,
      state.expiresAt
        ? "Ticket expires " + new Date(state.expiresAt).toLocaleString()
        : "",
      authRequired(state.mode)
        ? "Click to sign in."
        : "Click for connection options.",
    ]
      .filter(Boolean)
      .join("\n");
    this.item.show();
    if (state.expiresAt) {
      this.timer = setTimeout(
        () => {
          void this.refresh();
        },
        Math.min(
          2_147_000_000,
          Math.max(1000, state.expiresAt - Date.now() + 500),
        ),
      );
      this.timer.unref();
    }
  }
  async refresh(dir = this.state?.cwd || this.s.cwd, known?: Row) {
    if (
      !dir ||
      !v.workspace.isTrusted ||
      !v.workspace.getWorkspaceFolder(v.Uri.file(dir))
    )
      return;
    const version = ++this.version;
    const p = await examine(this.s, dir, known);
    if (version === this.version && !this.disposed) {
      const previous = this.state;
      if (
        !known &&
        !this.signingIn &&
        previous?.cwd === dir &&
        authRequired(previous.mode) &&
        (p.state.mode === "authenticated" || p.state.mode === "unrestricted") &&
        this.s.cwd === dir &&
        p.info?.clientRoot
      )
        await this.adopt(p);
      else this.update(p);
    }
    return p;
  }
  async discover() {
    if (!v.workspace.isTrusted || this.s.cwd || this.disposed) return;
    const saved = this.s.state.workspaceState.get<string>("directory");
    const roots = (v.workspace.workspaceFolders ?? []).filter(
      (r) => r.uri.scheme === "file",
    );
    const active = v.window.activeTextEditor?.document.uri;
    const dirs = new Set([
      saved,
      active?.scheme === "file" ? path.dirname(active.fsPath) : undefined,
      ...roots.map((r) => r.uri.fsPath),
    ]);
    const attempt = this.s.connectAttempt,
      version = this.version;
    let fallback: { probe: Probe; valid: boolean } | undefined;
    const superseded = () =>
      this.disposed ||
      attempt !== this.s.connectAttempt ||
      version !== this.version ||
      !!this.s.cwd;
    for (const dir of dirs) {
      if (
        !dir ||
        !v.workspace.getWorkspaceFolder(v.Uri.file(dir)) ||
        !v.workspace
          .getConfiguration("p4Workbench", v.Uri.file(dir))
          .get("autoConnect", true)
      )
        continue;
      const p = await examine(this.s, dir);
      const valid =
        !!p.info &&
        (await containsDirectory(this.s, dir, p).catch(() => false));
      if (superseded()) return;
      if (
        valid &&
        (p.state.mode === "authenticated" || p.state.mode === "unrestricted")
      ) {
        await this.adopt(p);
        return;
      }
      if (
        !fallback &&
        (valid || dir === saved || (await hasWorkspaceConfig(this.s, dir)))
      )
        fallback = { probe: p, valid };
    }
    if (fallback && !superseded()) {
      if (fallback.valid) await this.adopt(fallback.probe);
      else this.update(fallback.probe);
    }
  }
  private async adopt(p: Probe) {
    this.adopting = p;
    try {
      await this.s.useConnection(p.state.cwd, p.info);
    } finally {
      this.adopting = undefined;
    }
  }
  requestPassword(state: ConnectionState) {
    return v.window.showInputBox({
      title: "Sign in to Perforce",
      prompt: state.user + " at " + state.port,
      password: true,
      ignoreFocusOut: true,
    });
  }
  async open() {
    if (this.signingIn) return;
    const dir = this.state?.cwd || this.s.cwd;
    if (!dir) return this.s.connect();
    const attempt = this.s.connectAttempt,
      connectionId = this.s.connectionId;
    const current = () =>
      !this.disposed &&
      this.s.connectAttempt === attempt &&
      this.s.connectionId === connectionId;
    const before = await this.refresh(dir);
    if (!before || this.state !== before.state) return;
    const options = authRequired(before.state.mode)
      ? ["Sign in", "Refresh connection", "Connect or switch workspace"]
      : ["Refresh connection", "Connect or switch workspace"];
    const pick = await this.s.pages.pick(options, {
      title: labels[before.state.mode],
      placeHolder:
        before.state.user +
        "@" +
        before.state.client +
        " · " +
        before.state.port,
    });
    if (!current()) return;
    if (pick === "Connect or switch workspace") return this.s.connect();
    if (pick === "Refresh connection") {
      if (before.info?.clientRoot) return this.s.connect(dir);
      await this.refresh(dir);
      return;
    }
    if (pick !== "Sign in" || this.signingIn) return;
    this.signingIn = true;
    try {
      const password = await this.requestPassword(before.state);
      if (!password) return;
      if (/[\n\r\0]/.test(password))
        throw new Error("Enter a single-line Perforce password.");
      const live = await examine(this.s, dir);
      if (!current() || live.fingerprint !== before.fingerprint)
        throw new Error(
          "The Perforce connection changed. Open the current connection status to sign in.",
        );
      if (!authRequired(live.state.mode)) {
        this.update(live);
        return;
      }
      // Bind the password to the same server and account that the user saw.
      // Never display login output, including errors produced by auth triggers.
      const flags = [
        "-p",
        live.endpoint || "perforce:1666",
        "-u",
        live.state.user,
        "-c",
        live.state.client,
      ];
      try {
        await this.s.raw(dir, [...flags, "login"], {
          input: password + "\n",
          timeout: 30000,
        });
      } catch {
        await this.refresh(dir);
        throw new Error(
          "Perforce sign-in failed. Check your credentials. For browser or multifactor sign-in, use p4 login in the workspace terminal.",
        );
      }
      if (!current()) return;
      const result = await this.refresh(dir);
      if (
        result?.state.mode !== "authenticated" &&
        result?.state.mode !== "unrestricted"
      )
        throw new Error(
          "Perforce did not report an authenticated session. Check p4 login -s in the workspace terminal.",
        );
      if (result.info?.clientRoot) await this.adopt(result);
      return true;
    } finally {
      this.signingIn = false;
    }
  }
}
