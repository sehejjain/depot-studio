const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const v = require("vscode");
const { randomBytes } = require("node:crypto");
const { execFileSync } = require("node:child_process");

async function waitFor(check) {
  const end = Date.now() + 15000;
  while (!check() && Date.now() < end)
    await new Promise((resolve) => setTimeout(resolve, 75));
  assert.ok(check(), "Connection state reached the expected value");
}

exports.testConnection = async function (api, cwd) {
  const { session: s, connection, scm } = api;
  await waitFor(
    () =>
      s.cwd === cwd && scm.control && connection.state?.mode === "unrestricted",
  );
  assert.equal(connection.state.client, "workbench-test");
  assert.equal(connection.state.user, "workbench");
  const owner = "ticket-user",
    client = "ticket-client";
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "p4-workbench-auth-"));
  const dir = fs.mkdtempSync(path.join(cwd, "ticket-workspace-"));
  const server = path.join(base, "server"),
    tickets = path.join(base, "tickets");
  fs.mkdirSync(server);
  const daemon = process.env.P4D_BIN || "p4d",
    exe = s.exe;
  const quote = (value) => '"' + value.replaceAll('"', '\\"') + '"';
  const port =
    "rsh:" +
    quote(daemon) +
    " -i -r " +
    quote(server) +
    " -J off -L " +
    quote(path.join(base, "server.log"));
  const configFile = path.join(dir, process.env.P4CONFIG);
  const config = [
    "P4PORT=" + port,
    "P4USER=" + owner,
    "P4CLIENT=" + client,
    "P4TICKETS=" + tickets,
    "",
  ].join("\n");
  fs.writeFileSync(configFile, config);
  const p4 = (args, input) =>
    execFileSync(exe, args, {
      cwd: dir,
      env: { ...process.env, PWD: dir },
      input,
      stdio: ["pipe", "pipe", "pipe"],
      encoding: "utf8",
    });
  const configure = (setting) =>
    execFileSync(daemon, ["-r", server, "-cset " + setting], {
      cwd: server,
      stdio: "pipe",
    });
  const secret = randomBytes(24).toString("hex") + "Aa!";
  const originalPick = s.pages.pick,
    originalPassword = connection.requestPassword,
    originalRaw = s.raw;
  try {
    p4(["info"]);
    for (const setting of [
      "security=0",
      "dm.user.noautocreate=0",
      "dm.user.setinitialpasswd=1",
    ])
      configure(setting);
    p4(
      ["client", "-i"],
      "Client: " +
        client +
        "\nOwner: " +
        owner +
        "\nRoot: " +
        dir +
        "\nView:\n\t//depot/... //" +
        client +
        "/...\n",
    );
    for (const name of ["mapped", "excluded"])
      fs.mkdirSync(path.join(dir, name));
    const originalView = p4(["client", "-o", client]);
    p4(
      ["client", "-i"],
      originalView.replace(
        "//depot/... //" + client + "/...",
        "//depot/... //" +
          client +
          "/...\n\t-//depot/excluded/... //" +
          client +
          "/excluded/...",
      ),
    );
    async function discover(saved) {
      const testSession = new s.constructor(
        {
          extensionUri: s.state.extensionUri,
          workspaceState: { get: () => saved, update: async () => {} },
        },
        s.output,
      );
      const item = v.window.createStatusBarItem();
      const status = new connection.constructor(testSession, item);
      try {
        await status.discover();
        return testSession.cwd;
      } finally {
        status.dispose();
        testSession.changed.dispose();
        testSession.pages.dispose();
        item.dispose();
      }
    }
    assert.equal(
      await discover(path.join(dir, "mapped")),
      path.join(dir, "mapped"),
    );
    assert.equal(await discover(path.join(dir, "excluded")), cwd);
    p4(["passwd"], secret + "\n" + secret + "\n");
    configure("security=3");
    // Modern passwd may log the user in automatically.
    try {
      p4(["logout"]);
    } catch {}
    await s.connect(dir);
    await waitFor(
      () =>
        connection.state?.cwd === dir && connection.state.mode === "missing",
    );
    let password = secret + "wrong",
      writes = 0;
    s.raw = function (cwd, args, options) {
      if (args.includes("login")) {
        writes++;
        assert.ok(!args.some((arg) => arg.includes(secret)));
        assert.equal(options.input, password + "\n");
      }
      return originalRaw.call(this, cwd, args, options);
    };
    connection.requestPassword = async () => password;
    s.pages.pick = async (items) =>
      items.includes("Sign in") ? "Sign in" : undefined;
    await assert.rejects(
      connection.open(),
      (e) =>
        e.message.includes("sign-in failed") && !e.message.includes(secret),
    );
    assert.equal(connection.state.mode, "missing");
    const attempted = writes;
    connection.requestPassword = async () => {
      fs.writeFileSync(configFile, config.replace(port, "127.0.0.1:1"));
      return secret;
    };
    await assert.rejects(connection.open(), /connection changed/);
    assert.equal(writes, attempted);
    fs.writeFileSync(configFile, config);
    connection.requestPassword = async () => password;
    password = secret;
    assert.equal(await connection.open(), true);
    assert.equal(connection.state.mode, "authenticated");
    assert.equal(s.info.clientName, client);
    await connection.open();
    assert.equal(writes, 2);
    const group = p4(["group", "-o", "short-session"])
      .replace(/^Timeout:.*$/m, "Timeout: 2")
      .replace(/^Users:.*$/m, "Users:\n\t" + owner);
    p4(["group", "-i"], group);
    p4(["logout"]);
    assert.equal((await connection.refresh(dir)).state.mode, "missing");
    assert.equal(await connection.open(), true);
    await waitFor(() => connection.state?.mode === "expired");
    assert.equal(await connection.open(), true);
    assert.equal(connection.state.mode, "authenticated");
    assert.equal(writes, 4);
    fs.writeFileSync(configFile, config.replace(port, "127.0.0.1:1"));
    const unreachable = (await connection.refresh(dir)).state;
    assert.equal(unreachable.mode, "unreachable");
    assert.equal(unreachable.port, "127.0.0.1:1");
    assert.equal(unreachable.user, owner);
    fs.writeFileSync(configFile, config);
  } finally {
    s.pages.pick = originalPick;
    connection.requestPassword = originalPassword;
    s.raw = originalRaw;
    await s.connect(cwd);
    await waitFor(
      () =>
        connection.state?.cwd === cwd &&
        connection.state.mode === "unrestricted",
    );
    fs.rmSync(dir, { recursive: true });
    fs.rmSync(base, { recursive: true });
  }
};
