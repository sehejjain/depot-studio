const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.testCLRevert = async function (api, cwd) {
  const { session, scm } = api;
  const raw = (args, input) => session.raw(cwd, args, { input });
  const create = async (description) =>
    (await raw(["change", "-i"], newChangeSpec(description))).match(
      /Change (\d{7})/,
    )[1];
  const id = await create(descriptions.first);
  const other = await create(descriptions.second);
  const folder = path.join(cwd, "changelist-revert");
  fs.mkdirSync(folder);
  const names = ["edit @#%", "delete", "before", "other", "keep"];
  const file = (name) => path.join(folder, name);
  const depot = (name) => "//depot/changelist-revert/" + name;
  const edit = depot("edit %40%23%25"),
    add = depot("added");
  for (const name of names) fs.writeFileSync(file(name), name + "\n");
  await raw(["add", "-f", ...names.map(file)]);
  await raw(["submit", "-d", descriptions.draft, depot("...")]);
  await raw(["edit", "-c", id, edit, depot("before"), depot("keep")]);
  await raw(["move", "-c", id, depot("before"), depot("after")]);
  await raw(["delete", "-c", id, depot("delete")]);
  await raw(["edit", "-c", other, depot("other")]);
  fs.writeFileSync(file("added"), "keep the local add\n");
  await raw(["add", "-c", id, add]);
  fs.writeFileSync(file(names[0]), "a shelf version\n");
  await raw(["shelve", "-c", id]);
  fs.writeFileSync(file(names[0]), "working version\n");
  const shelf = await raw(["describe", "-S", "-s", id]);
  const shelvedBytes = () => raw(["print", "-q", edit + "@=" + id]);
  const opened = async (change) =>
    (await session.query(cwd, ["opened", "-c", change]))
      .map((r) => r.depotFile)
      .sort();
  const original = await opened(id);
  await scm.refresh();
  const state = (name) => {
    const row = scm.groups
      .get(id)
      .resourceStates.find((r) => r.p4Source?.depotFile === name);
    assert.ok(row, name);
    return row;
  };
  const renamed = state(depot("before"));
  const edited = state(edit);
  const priorPick = session.pages.pick;
  const run = (row, ask) => api.revertOpened(id, row, ask);
  try {
    session.pages.pick = async (choices) => {
      const move = choices.find((choice) =>
        choice.label.includes(depot("before")),
      );
      assert.ok(move.label.includes(depot("after")));
      assert.ok(
        !choices.some((choice) => choice.label.includes(depot("other"))),
      );
      return undefined;
    };
    assert.equal(
      await run(undefined, () => assert.fail("canceled selection")),
      false,
    );
    const approve = async () => true;
    assert.equal(
      await run(edited, async (title, detail) => {
        assert.ok(title.includes("#" + id));
        assert.ok(detail.includes(edit) && detail.includes(file(names[0])));
        return false;
      }),
      false,
    );
    await assert.rejects(
      run(edited, async () => {
        fs.writeFileSync(file(names[0]), "changed during confirmation\n");
        return true;
      }),
      /changed/i,
    );
    assert.deepEqual(await opened(id), original);
    const renameEditor = await v.window.showTextDocument(
      v.Uri.file(file("after")),
    );
    await renameEditor.edit((builder) =>
      builder.insert(new v.Position(0, 0), "unsaved "),
    );
    await assert.rejects(
      run(renamed, () => assert.fail("cannot revert a dirty move")),
      /unsaved/i,
    );
    await renameEditor.document.save();
    assert.deepEqual(await opened(id), original);
    assert.equal(await run(renamed, approve), true);
    assert.ok(!fs.existsSync(file("after")));
    assert.equal(fs.readFileSync(file("before"), "utf8"), "before\n");
    await assert.rejects(run(renamed, approve), /changed/i);
    session.pages.pick = async (choices) =>
      choices.filter((r) => !r.label.includes(depot("keep")));
    assert.equal(
      await run(undefined, async (title, detail) => {
        assert.ok(title.includes("3 files"));
        assert.ok(detail.includes("keep the local file"));
        return true;
      }),
      true,
    );
    assert.deepEqual(await opened(id), [depot("keep")]);
    assert.deepEqual(await opened(other), [depot("other")]);
    assert.equal(fs.readFileSync(file(names[0]), "utf8"), names[0] + "\n");
    assert.equal(
      fs.readFileSync(file("added"), "utf8"),
      "keep the local add\n",
    );
    assert.equal(fs.readFileSync(file("delete"), "utf8"), "delete\n");
    assert.equal(await raw(["describe", "-S", "-s", id]), shelf);
    assert.equal(await shelvedBytes(), "a shelf version\n");
    await raw(["reopen", "-c", "default", depot("other")]);
    await scm.refresh();
    const defaultRow = scm.groups
      .get("default")
      .resourceStates.find((r) => r.p4Source?.depotFile === depot("other"));
    assert.ok(defaultRow);
    const alias = path.join(cwd, "changelist-revert-working-alias");
    let linked = true;
    try {
      fs.symlinkSync(file("other"), alias, "file");
    } catch (e) {
      if (process.platform !== "win32" || e.code !== "EPERM") throw e;
      linked = false;
    }
    if (linked) {
      const aliasEditor = await v.window.showTextDocument(v.Uri.file(alias));
      await aliasEditor.edit((builder) =>
        builder.insert(new v.Position(0, 0), "alias "),
      );
      await assert.rejects(
        api.revertOpened("default", defaultRow, () =>
          assert.fail("dirty alias"),
        ),
        /unsaved/i,
      );
      await aliasEditor.document.save();
    }
    assert.equal(
      await api.revertOpened("default", defaultRow, async (title) => {
        assert.ok(title.includes("the default changelist"));
        return true;
      }),
      true,
    );
    assert.equal(fs.readFileSync(file("other"), "utf8"), "other\n");
    assert.deepEqual(await opened(id), [depot("keep")]);
  } finally {
    session.pages.pick = priorPick;
  }
};
