const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { changeForm } = require("../src/p4.ts");
const {
  descriptions,
  newChangeSpec,
  assertTestChange,
} = require("./changes.cjs");

function routeTimeouts(bulkTimeout) {
  const resources = [
    "accounts",
    "alerts",
    "assets",
    "audits",
    "billing",
    "devices",
    "events",
    "groups",
    "invoices",
    "orders",
    "reports",
    "users",
  ];
  return [
    "export const timeoutsInSeconds = {",
    ...resources.flatMap((name) => [
      "  " + name + ": {",
      "    create: 20,",
      "    read: 10,",
      "    update: 20,",
      "    delete: 15,",
      "    export: " + bulkTimeout + ",",
      "    import: " + bulkTimeout + ",",
      "  },",
    ]),
    "} as const;",
    "",
  ].join("\n");
}

function fixture() {
  const base = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "p4-workbench-test-")),
  );
  const root = path.join(base, "workspace");
  const server = path.join(base, "server");
  fs.mkdirSync(root);
  fs.mkdirSync(server);
  const exe = process.env.P4_BIN || "p4";
  const daemon = process.env.P4D_BIN || "p4d";
  const quote = (value) => '"' + value.replaceAll('"', '\\"') + '"';
  const env = {
    ...process.env,
    P4PORT:
      "rsh:" +
      quote(daemon) +
      " -i -r " +
      quote(server) +
      " -J off -L " +
      quote(path.join(base, "server.log")),
    P4CLIENT: "workbench-test",
    P4USER: "workbench",
    P4TICKETS: path.join(base, "tickets"),
    P4TRUST: path.join(base, "trust"),
    P4CONFIG: ".workbench-test-config",
    P4ENVIRO: path.join(base, "p4env"),
  };
  delete env.P4PASSWD;
  const p4 = (args, input) =>
    execFileSync(exe, args, {
      cwd: root,
      env,
      input,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
    });
  p4(["info"]);
  // This disposable server communicates only over the child process's stdin and stdout.
  for (const setting of ["security=0", "dm.user.noautocreate=0"]) {
    execFileSync(daemon, ["-r", server, "-cset " + setting], {
      env,
      cwd: server,
      stdio: "pipe",
    });
  }
  p4(
    ["client", "-i"],
    "Client: workbench-test\nOwner: workbench\nRoot: " +
      root +
      "\nView:\n\t//depot/... //workbench-test/...\n",
  );
  const file = path.join(root, "sample.txt");
  const added = path.join(root, "new.txt");
  const historyFile = path.join(root, "timeouts.ts");
  p4(["counter", "-f", "change", "1837460"]);
  fs.writeFileSync(file, "first line\nkeep this line\n");
  fs.writeFileSync(historyFile, routeTimeouts(30));
  p4(["add", file, historyFile]);
  p4(["submit", "-d", descriptions.first]);
  const firstCl = p4(["counter", "change"]).trim();
  p4(["-u", "teammate", "edit", file, historyFile]);
  fs.writeFileSync(file, "second line\nkeep this line\n");
  fs.writeFileSync(historyFile, routeTimeouts(60));
  p4(["-u", "teammate", "submit", "-d", descriptions.second]);
  const secondCl = p4(["counter", "change"]).trim();
  const cl = p4(["change", "-i"], newChangeSpec(descriptions.shelf)).match(
    /Change (\d+)/,
  )[1];
  p4(["edit", "-c", cl, file]);
  fs.writeFileSync(file, "shelved line\nkeep this line\n");
  fs.writeFileSync(added, "added on shelf\n");
  p4(["add", "-c", cl, added]);
  p4(["shelve", "-c", cl]);
  fs.writeFileSync(file, "working line\nkeep this line\n");
  p4(
    ["depot", "-i"],
    "Depot: product\nOwner: workbench\nType: stream\nMap: product/...\nStreamDepth: //product/1\n",
  );
  for (const [name, type, parent] of [
    ["main", "mainline", "none"],
    ["dev", "development", "//product/main"],
  ]) {
    const template = p4([
      "stream",
      "-o",
      "-t",
      type,
      ...(parent === "none" ? [] : ["-P", parent]),
      "//product/" + name,
    ]);
    p4(["stream", "-i"], template);
    // Saving a stream spec creates a submitted changelist with a generated description.
    const id = p4(["counter", "change"]).trim();
    p4(
      ["change", "-u", "-i"],
      changeForm(p4(["change", "-o", id]), descriptions[name]),
    );
  }
  p4(
    ["-u", "teammate", "client", "-i"],
    "Client: peer-workspace\nOwner: teammate\nRoot: " +
      base +
      "\nView:\n\t//depot/... //peer-workspace/...\n",
  );
  for (const owner of ["workbench", "teammate"])
    p4(
      ["-u", owner, "branch", "-i"],
      "Branch: " +
        owner +
        "-mapping\nOwner: " +
        owner +
        "\nView:\n\t//depot/main/... //depot/dev/...\n",
    );
  const alternateCl = p4(
    ["change", "-i"],
    newChangeSpec(descriptions.alternate),
  ).match(/Change (\d+)/)[1];
  const records = p4(["-ztag", "-Mj", "changes", "-l"])
    .trim()
    .split("\n")
    .map(JSON.parse);
  records.forEach(assertTestChange);
  return {
    root,
    base,
    env,
    exe,
    p4,
    file,
    historyFile,
    firstCl,
    alternateCl,
    secondCl,
    cl,
    dispose: () => fs.rmSync(base, { recursive: true }),
  };
}
module.exports = { fixture };
