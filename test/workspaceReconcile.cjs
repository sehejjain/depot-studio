const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions } = require("./changes.cjs");

exports.testWorkspaceReconcile = async function (api, cwd) {
  const { session, actions } = api;
  const testDir = path.join(cwd, "reconcile-scope-test");
  const subdir = path.join(testDir, "nested");
  const sibling = path.join(testDir, "sibling");
  const depot = "//depot/reconcile-scope-test/";
  const local = (name) => path.join(testDir, name);
  const savedCwd = session.cwd;
  const oldPick = session.pages.pick;
  const oldConfirm = actions.confirmPreview;
  const opened = async () =>
    (await session.query(cwd, ["opened"]))
      .filter((r) => r.depotFile)
      .map((r) => [r.depotFile, r.action, r.change])
      .sort(([a], [b]) => a.localeCompare(b));
  fs.mkdirSync(subdir, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  fs.writeFileSync(local("nested/edit.txt"), "first version of nested file\n");
  fs.writeFileSync(
    local("sibling/deleted.txt"),
    "previous documentation\n".repeat(120),
  );
  await session.raw(cwd, [
    "add",
    local("nested/edit.txt"),
    local("sibling/deleted.txt"),
  ]);
  await session.raw(cwd, ["submit", "-d", descriptions.offline, depot + "..."]);
  fs.chmodSync(local("nested/edit.txt"), 0o644);
  fs.writeFileSync(local("nested/edit.txt"), "changed off-editor\n");
  fs.unlinkSync(local("sibling/deleted.txt"));
  const names = [
    "nested/ordinary.txt",
    "sibling/literal*.txt",
    "sibling/literal-match.txt",
    "sibling/literal%2A.txt",
    "sibling/ignored.tmp",
  ];
  for (const name of names)
    fs.writeFileSync(local(name), "new disk bytes for " + name + "\n");
  fs.writeFileSync(local(".p4ignore"), "ignored.tmp\n.p4ignore\n");
  const baseline = await opened();
  const included = new Map([
    ["nested/edit.txt", "edit"],
    ["nested/ordinary.txt", "add"],
    ["sibling/deleted.txt", "delete"],
    ["sibling/literal*.txt", "add"],
    ["sibling/literal-match.txt", "add"],
    ["sibling/literal%2A.txt", "add"],
  ]);
  const depotName = (name) =>
    depot + name.replaceAll("%", "%25").replaceAll("*", "%2A");
  const keyOf = (item) =>
    [...included.keys(), "sibling/ignored.tmp"].find(
      (name) =>
        [item.localPath, item.label, item.detail, item.spec].includes(
          local(name),
        ) || [item.label, item.detail, item.spec].includes(depotName(name)),
    );
  let pick = () => undefined;
  let approve = false;
  let confirms = 0;
  try {
    await session.connect(subdir);
    assert.equal(session.info.clientRoot, cwd);
    assert.equal(session.cwd, subdir);
    session.pages.pick = async (choices, options) => {
      assert.equal(options.canPickMany, true);
      return pick(choices);
    };
    actions.confirmPreview = async () => {
      confirms++;
      return approve;
    };
    pick = (choices) => {
      assert.deepEqual(choices.map(keyOf).filter(Boolean).sort(), [
        "nested/edit.txt",
        "nested/ordinary.txt",
      ]);
      return undefined;
    };
    await actions.preview("reconcile", v.Uri.file(subdir));
    assert.equal(
      confirms,
      0,
      "Cancelling the folder selection does not reach confirmation",
    );
    assert.deepEqual(await opened(), baseline);

    let previews = 0;
    const selected = new Set([
      "nested/edit.txt",
      "nested/ordinary.txt",
      "sibling/deleted.txt",
      "sibling/literal*.txt",
    ]);
    pick = (choices) => {
      previews++;
      const rows = choices
        .map((item) => [keyOf(item), item])
        .filter(([name]) => name);
      assert.deepEqual(
        rows.map(([name]) => name).sort(),
        [...included.keys()].sort(),
        "The client-wide preview reaches the sibling, preserves distinct literal names, and honors P4IGNORE",
      );
      for (const [name, item] of rows)
        assert.ok(
          item.description.includes(included.get(name)),
          name + " " + item.description,
        );
      return rows
        .filter(([name]) => selected.has(name))
        .map(([, item]) => item);
    };
    await actions.preview("reconcile", undefined, true);
    assert.equal(previews, 1);
    assert.equal(confirms, 1);
    assert.deepEqual(
      await opened(),
      baseline,
      "Declining confirm leaves all candidate files unopened",
    );

    approve = true;
    await v.commands.executeCommand("p4Workbench.reconcileWorkspace");
    assert.equal(previews, 2);
    assert.equal(confirms, 2);
    const result = await opened();
    assert.deepEqual(
      result.filter(([name]) => !name.startsWith(depot)),
      baseline,
    );
    assert.deepEqual(
      new Map(
        result
          .filter(([name]) => name.startsWith(depot))
          .map(([name, action]) => [name, action]),
      ),
      new Map(
        [...selected].map((name) => [depotName(name), included.get(name)]),
      ),
    );
    assert.equal(
      fs.readFileSync(local("nested/edit.txt"), "utf8"),
      "changed off-editor\n",
    );
    assert.ok(!fs.existsSync(local("sibling/deleted.txt")));
    for (const name of names)
      assert.equal(
        fs.readFileSync(local(name), "utf8"),
        "new disk bytes for " + name + "\n",
      );
  } finally {
    session.pages.pick = oldPick;
    actions.confirmPreview = oldConfirm;
    await session.query(cwd, ["revert", "-k", depot + "..."]);
    await session.connect(savedCwd);
  }
};
