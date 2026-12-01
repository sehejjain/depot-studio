const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const v = require("vscode");

exports.testWorkspaceHub = async function (api, cwd) {
  const { session, workspaceHub } = api;
  const base = path.dirname(cwd);
  const project = path.join(base, "sibling project");
  const nested = path.join(project, "tools");
  const empty = path.join(base, "folder only");
  await fs.mkdir(nested, { recursive: true });
  await fs.mkdir(empty);
  assert.equal(v.workspace.getWorkspaceFolder(v.Uri.file(project)), undefined);
  const workspaceFiles = [
    path.join(project, "product.code-workspace"),
    path.join(nested, "tools.code-workspace"),
  ];
  for (const file of workspaceFiles)
    await fs.writeFile(file, JSON.stringify({ folders: [{ path: "." }] }));

  async function addClient(name, root, options = []) {
    await session.raw(cwd, ["client", "-i"], {
      input: [
        "Client: " + name,
        "Owner: " + session.info.userName,
        "Root: " + root,
        ...options,
        "View:",
        "\t//depot/... //" + name + "/...",
        "",
      ].join("\n"),
    });
  }
  await addClient("hub-project", project);
  await addClient("hub-empty", empty);
  await addClient("hub-alt", path.join(base, "unavailable root"), [
    "AltRoots:",
    "\t" + project,
  ]);
  await addClient("hub-other-host", project, ["Host: other-host.invalid"]);
  assert.ok(
    (await v.commands.getCommands()).includes("p4Workbench.openWorkspaceHub"),
  );
  const clients = await workspaceHub.getChildren();
  const client = (name) => clients.find((c) => c.label === name);
  assert.ok(client("workbench-test"));
  assert.equal(client("peer-workspace"), undefined);
  async function destinations(name) {
    const node = client(name);
    assert.ok(node, "Expected owned workspace " + name);
    const items = await workspaceHub.getChildren(node);
    const targets = [];
    for (const item of items) {
      if (!item.command) continue;
      assert.equal(item.command.command, "vscode.openFolder");
      const [target, options] = item.command.arguments;
      assert.equal(target.toString(), item.resourceUri.toString());
      assert.equal(options.forceNewWindow, true);
      targets.push(target.fsPath);
    }
    return targets.sort();
  }
  assert.deepEqual(
    await destinations("hub-project"),
    workspaceFiles.toSorted(),
  );
  assert.deepEqual(await destinations("hub-empty"), [empty]);
  assert.deepEqual(await destinations("hub-alt"), workspaceFiles.toSorted());
  assert.deepEqual(await destinations("hub-other-host"), []);
};
