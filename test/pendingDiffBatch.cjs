const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.checkPendingDiffBatch = async function (api, file) {
  const session = api.session,
    cwd = path.dirname(file.fsPath);
  const dir = fs.mkdtempSync(path.join(cwd, "pending-diff-"));
  const disk = (name) => path.join(dir, name);
  const depot = (name) => "//depot/" + path.basename(dir) + "/" + name;
  const raw = (args, input) => session.raw(cwd, args, { input });
  const makeChange = async (desc) => {
    const result = await raw(["change", "-i"], newChangeSpec(desc));
    return result.match(/Change (\d{7}) created/)[1];
  };
  const literal = "added #1.txt",
    encoded = depot("added %231.txt");
  for (const name of ["edited.txt", "deleted.txt", "only-delete.txt"])
    fs.writeFileSync(disk(name), "submitted\n");
  await raw([
    "add",
    disk("edited.txt"),
    disk("deleted.txt"),
    disk("only-delete.txt"),
  ]);
  const submitted = await raw([
    "submit",
    "-d",
    descriptions.first,
    depot("..."),
  ]);
  const base = submitted.match(/Change (\d{7}) submitted/)[1];
  const numbered = await makeChange(descriptions.shelf),
    deletion = await makeChange(descriptions.offline);
  const originalQuery = session.query,
    originalReport = session.report;
  const mappingCalls = [];
  let error, simulate;
  session.report = (e) => {
    error = e;
  };
  session.query = async function (dir, args, options) {
    const rows = await originalQuery.call(this, dir, args, options);
    if (!args.includes("where")) return rows;
    mappingCalls.push({ args, input: options?.input });
    return simulate ? simulate(rows) : rows;
  };

  async function open(id, mode, expectedMaps) {
    error = undefined;
    mappingCalls.length = 0;
    await v.commands.executeCommand("p4Workbench.review", cwd, id, mode);
    assert.equal(
      mappingCalls.length,
      expectedMaps ? 1 : 0,
      "where calls for " + mode + " " + id,
    );
    if (expectedMaps) {
      assert.deepEqual(mappingCalls[0].args, ["-x", "-", "where"]);
      const input = mappingCalls[0].input.trimEnd().split(/\r?\n/);
      for (const name of expectedMaps) assert.ok(input.includes(name), name);
      assert.ok(
        !input.includes(depot("deleted.txt")),
        "Deleted files need no local mapping",
      );
    }
    if (error) return;
    const title = id === "default" ? "Default changelist" : "#" + id;
    for (let i = 0; i < 100; i++) {
      const tab = v.window.tabGroups.activeTabGroup.activeTab;
      if (tab?.label.includes(title) && tab.input?.textDiffs?.length)
        return tab;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail("No multi-file diff for " + title);
  }
  function checkPair(tab, name, before, after) {
    const pair = tab.input.textDiffs.find(
      ({ original }) => JSON.parse(original.query).depot === name,
    );
    assert.ok(pair, "Native diff includes " + name);
    assert.equal(pair.original.scheme, "p4-revision");
    assert.equal(JSON.parse(pair.original.query).version, before);
    if (after.startsWith("/") || path.win32.isAbsolute(after)) {
      assert.equal(pair.modified.scheme, "file");
      assert.equal(pair.modified.fsPath, after);
    } else {
      assert.equal(pair.modified.scheme, "p4-revision");
      assert.deepEqual(JSON.parse(pair.modified.query), {
        cwd,
        depot: name,
        version: after,
      });
    }
  }

  try {
    await raw(["edit", "-c", numbered, disk("edited.txt")]);
    fs.writeFileSync(disk("edited.txt"), "pending edit\n");
    await raw(["delete", "-c", numbered, disk("deleted.txt")]);
    await raw(["delete", "-c", deletion, disk("only-delete.txt")]);
    fs.writeFileSync(disk(literal), "literal hash in filename\n");
    await raw(["add", "-f", "-c", numbered, disk(literal)]);
    await raw(["shelve", "-c", numbered]);

    const mappings = [encoded, depot("edited.txt")];
    let tab = await open(numbered, "pending", mappings);
    assert.ifError(error);
    checkPair(tab, encoded, "", disk(literal));
    checkPair(tab, depot("edited.txt"), "#1", disk("edited.txt"));
    checkPair(tab, depot("deleted.txt"), "#1", "");
    await v.window.tabGroups.close(tab);
    tab = await open(numbered, "shelved");
    assert.ifError(error);
    checkPair(tab, encoded, "", "@=" + numbered);
    await v.window.tabGroups.close(tab);
    tab = await open(base, "submitted");
    assert.ifError(error);
    checkPair(tab, depot("edited.txt"), "", "#1");
    await v.window.tabGroups.close(tab);
    tab = await open(deletion, "pending");
    assert.ifError(error);
    checkPair(tab, depot("only-delete.txt"), "#1", "");
    await v.window.tabGroups.close(tab);

    await raw(["reopen", "-c", "default", encoded, depot("edited.txt")]);
    tab = await open("default", "pending", mappings);
    assert.ifError(error);
    checkPair(tab, encoded, "", disk(literal));
    checkPair(tab, depot("edited.txt"), "#1", disk("edited.txt"));
    await v.window.tabGroups.close(tab);
    await raw(["reopen", "-c", numbered, encoded, depot("edited.txt")]);

    // These are both valid responses when views change between describe and where.
    for (simulate of [
      (rows) => rows.filter((row) => row.depotFile !== encoded),
      (rows) => [
        ...rows,
        { ...rows.find((row) => row.depotFile === encoded), unmap: "" },
      ],
    ]) {
      const prior = v.window.tabGroups.activeTabGroup.activeTab;
      assert.equal(await open(numbered, "pending", mappings), undefined);
      assert.match(String(error), /map|unavailable/i);
      assert.equal(
        v.window.tabGroups.activeTabGroup.activeTab,
        prior,
        "Mapping failure must not open a partial diff",
      );
    }
    simulate = (rows) =>
      rows.map((row) => ({ ...row, clientFile: "//peer-workspace/other.txt" }));
    assert.equal(await open(numbered, "pending", mappings), undefined);
    assert.match(String(error), /owning client/);
    simulate = async (rows) => {
      await session.connect(cwd);
      return rows;
    };
    assert.equal(await open(numbered, "pending", mappings), undefined);
    assert.match(String(error), /workspace changed/);
  } finally {
    session.query = originalQuery;
    session.report = originalReport;
    for (const id of [numbered, deletion, "default"]) {
      const opened = await session.query(cwd, [
        "opened",
        "-c",
        id,
        depot("..."),
      ]);
      if (opened.some((row) => row.depotFile))
        await raw(["revert", "-c", id, depot("...")]);
    }
    const [shelf] = await session.query(cwd, [
      "describe",
      "-s",
      "-S",
      numbered,
    ]);
    if (shelf?.depotFile0) await raw(["shelve", "-d", "-c", numbered]);
    await raw(["change", "-d", numbered]);
    await raw(["change", "-d", deletion]);
  }
};
