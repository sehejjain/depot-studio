const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.testSelectiveUnshelve = async function (api, cwd) {
  const { session, actions } = api;
  const folder = fs.mkdtempSync(path.join(cwd, "partial-shelf-"));
  const area = path.basename(folder);
  const peerRoot = fs.mkdtempSync(
    path.join(path.dirname(cwd), "shelf-author-"),
  );
  const peerClient = path.basename(peerRoot);
  const raw = (args, input) => session.raw(cwd, args, { input });
  const peer = (args, input) =>
    raw(["-u", "shelf-author", "-c", peerClient, ...args], input);
  const local = (name) => path.join(folder, name);
  const author = (name) => path.join(peerRoot, area, name);
  const depot = (name) => "//depot/" + area + "/" + name;
  const literal = "rate #1@50%.txt";
  const special = depot("rate %231%4050%25.txt");
  const added = depot("added.txt"),
    removed = depot("remove.txt");
  const oldName = depot("old.txt"),
    newName = depot("renamed.txt");
  const keep = depot("keep.txt");
  const scope = depot("...");
  const read = (name) => fs.readFileSync(local(name), "utf8");
  const openFiles = async () =>
    (await session.query(cwd, ["opened", scope]))
      .map((row) => [row.depotFile, row.change, row.action])
      .sort(([a], [b]) => a.localeCompare(b));
  const createChange = async (run, desc) =>
    (await run(["change", "-i"], newChangeSpec(desc))).match(
      /Change (\d+) created/,
    )[1];

  await peer(
    ["client", "-i"],
    [
      "Client: " + peerClient,
      "Owner: shelf-author",
      "Root: " + peerRoot,
      "View:",
      "\t//depot/... //" + peerClient + "/...",
      "",
    ].join("\n"),
  );
  const bases = [literal, "remove.txt", "old.txt", "keep.txt"];
  for (const name of bases)
    fs.writeFileSync(local(name), "base " + name + "\n");
  await raw(["add", "-f", ...bases.map(local)]);
  await raw(["submit", "-d", descriptions.first, scope]);
  await peer(["sync", scope]);
  const source = await createChange(peer, descriptions.shelf);
  const target = await createChange(raw, descriptions.draft);
  await peer(["edit", "-c", source, special, keep, oldName]);
  fs.writeFileSync(author(literal), "author edit one\n");
  fs.writeFileSync(author("keep.txt"), "author working independently\n");
  await peer(["delete", "-c", source, removed]);
  await peer(["move", "-c", source, oldName, newName]);
  fs.writeFileSync(author("added.txt"), "shelved addition\n");
  await peer(["add", "-c", source, author("added.txt")]);
  await peer(["shelve", "-c", source]);
  await raw(["edit", keep]);
  fs.writeFileSync(local("keep.txt"), "existing local edit\n");
  const working = await v.window.showTextDocument(
    v.Uri.file(local("keep.txt")),
  );
  assert.ok(
    await working.edit((edit) => edit.insert(new v.Position(0, 0), "unsaved ")),
  );
  const untouched = await openFiles();
  const originalPick = session.pages.pick;
  const originalConfirm = actions.confirmUnshelve;
  const originalReport = session.report;
  let select, confirmation, reported;
  session.report = (error) => {
    reported = error;
  };
  session.pages.pick = async (choices, options) => {
    if (options.canPickMany) return select(choices);
    return (
      choices.find((choice) => choice.id === source) ??
      choices.find((choice) => choice.id === target)
    );
  };
  actions.confirmUnshelve = (...args) => confirmation(...args);
  function choose(...paths) {
    return (choices) => {
      const rows = choices.filter((c) =>
        c.files.some((f) => paths.includes(f.depotFile)),
      );
      assert.deepEqual(
        rows.flatMap((c) => c.files.map((f) => f.depotFile)).sort(),
        [...paths].sort(),
      );
      return rows;
    };
  }
  const run = async () => {
    reported = undefined;
    await v.commands.executeCommand("p4Workbench.unshelveSelected");
    if (reported instanceof assert.AssertionError) throw reported;
    return reported;
  };
  function assertLocalEdits() {
    assert.equal(read("keep.txt"), "existing local edit\n");
    assert.equal(working.document.getText(), "unsaved existing local edit\n");
    assert.ok(working.document.isDirty);
  }
  try {
    select = (choices) => {
      const selected = choices.filter((c) => c.picked);
      assert.deepEqual(
        selected.flatMap((c) => c.files.map((f) => f.depotFile)).sort(),
        [oldName, newName].sort(),
      );
      return undefined;
    };
    await actions.unshelveSelected(source, oldName);
    select = (choices) => {
      assert.ok(choices.every((c) => !c.picked));
      const rename = choices.find((c) =>
        c.files.some((f) => f.depotFile === oldName),
      );
      assert.deepEqual(
        rename.files.map((f) => [f.depotFile, f.action]).sort(),
        [
          [oldName, "move/delete"],
          [newName, "move/add"],
        ].sort(),
      );
      return undefined;
    };
    confirmation = () =>
      assert.fail("A cancelled selection reached confirmation");
    assert.equal(await run(), undefined);
    assert.deepEqual(await openFiles(), untouched);

    select = choose(special, added);
    let confirmations = 0;
    confirmation = () => {
      confirmations++;
      return false;
    };
    assert.equal(await run(), undefined);
    assert.equal(confirmations, 1);
    assert.deepEqual(await openFiles(), untouched);
    assert.equal(fs.existsSync(local("added.txt")), false);

    select = choose(keep);
    confirmation = () => {
      confirmations++;
      return false;
    };
    assert.ok(
      await run(),
      "A selected file with local edits must be protected",
    );
    assert.equal(confirmations, 1);
    assert.deepEqual(await openFiles(), untouched);
    assertLocalEdits();

    fs.writeFileSync(local("added.txt"), "untracked addition\n");
    select = choose(added);
    assert.ok(
      await run(),
      "A selected shelf add must preserve a local untracked file",
    );
    assert.equal(confirmations, 1);
    assert.equal(read("added.txt"), "untracked addition\n");
    assert.deepEqual(await openFiles(), untouched);
    fs.unlinkSync(local("added.txt"));

    select = choose(special);
    confirmation = () => {
      fs.chmodSync(local(literal), 0o644);
      fs.writeFileSync(local(literal), "unopened edit after preview\n");
      return true;
    };
    assert.ok(
      await run(),
      "A local edit made during confirmation must survive",
    );
    assert.equal(read(literal), "unopened edit after preview\n");
    assert.deepEqual(await openFiles(), untouched);
    fs.writeFileSync(local(literal), "base " + literal + "\n");
    fs.chmodSync(local(literal), 0o444);

    select = choose(special);
    confirmation = async () => {
      fs.writeFileSync(author(literal), "author edit two\n");
      await peer(["shelve", "-f", "-c", source, special]);
      return true;
    };
    assert.match(String(await run()), /shelf|changed|stale/i);
    assert.deepEqual(await openFiles(), untouched);
    assert.equal(read(literal), "base " + literal + "\n");
    const reviewedShelf = await raw(["describe", "-S", "-s", source]);

    // Simulate an interrupted multi-file apply after the server opened one file.
    const query = session.query;
    let refreshed = 0;
    const listener = session.changed.event(() => refreshed++);
    select = choose(special, added);
    confirmation = () => true;
    try {
      session.query = async function (dir, args, options) {
        if (args[0] === "unshelve" && !args.includes("-n")) {
          const paths = args.filter((arg) => arg.startsWith("//"));
          assert.deepEqual(paths.sort(), [special, added].sort());
          await query.call(
            this,
            dir,
            args.filter((arg) => arg !== added),
            options,
          );
          throw new Error("Interrupted after one file");
        }
        return query.call(this, dir, args, options);
      };
      assert.match(String(await run()), /interrupted|partial/i);
    } finally {
      session.query = query;
      listener.dispose();
    }
    assert.ok(refreshed, "A partial write refreshes pending changes");
    assert.deepEqual(
      await openFiles(),
      [...untouched, [special, target, "edit"]].sort(([a], [b]) =>
        a.localeCompare(b),
      ),
    );
    assert.equal(fs.existsSync(local("added.txt")), false);
    await raw(["revert", "-c", target, special]);

    assert.equal(await run(), undefined);
    assert.deepEqual(
      await openFiles(),
      [...untouched, [special, target, "edit"], [added, target, "add"]].sort(
        ([a], [b]) => a.localeCompare(b),
      ),
    );
    assert.equal(read(literal), "author edit two\n");
    assert.equal(read("added.txt"), "shelved addition\n");
    assert.equal(read("remove.txt"), "base remove.txt\n");
    assert.equal(read("old.txt"), "base old.txt\n");
    assert.equal(fs.existsSync(local("renamed.txt")), false);
    assertLocalEdits();

    select = choose(removed, oldName, newName);
    assert.equal(await run(), undefined);
    assert.equal(fs.existsSync(local("remove.txt")), false);
    assert.equal(fs.existsSync(local("old.txt")), false);
    assert.equal(read("renamed.txt"), "base old.txt\n");
    const staged = await session.query(cwd, ["opened", "-c", target, scope]);
    assert.deepEqual(
      staged.map((r) => [r.depotFile, r.action]).sort(),
      [
        [added, "add"],
        [removed, "delete"],
        [oldName, "move/delete"],
        [newName, "move/add"],
        [special, "edit"],
      ].sort(),
    );
    assertLocalEdits();

    await raw(["reopen", "-c", target, keep]);
    select = choose(keep);
    assert.match(String(await run()), /unsaved|dirty|save/i);
    assertLocalEdits();
    assert.ok(await working.document.save());
    const saved = read("keep.txt");
    assert.equal(saved, "unsaved existing local edit\n");
    await raw(["reopen", "-c", "default", keep]);
    assert.ok(await run(), "An open file in another changelist stays there");
    assert.equal(
      (await session.query(cwd, ["opened", keep]))[0].change,
      "default",
    );
    assert.equal(read("keep.txt"), saved);

    await raw(["reopen", "-c", target, keep]);
    assert.equal(await run(), undefined);
    assert.equal(
      read("keep.txt"),
      saved,
      "Unshelving over an edit preserves its saved contents",
    );
    const resolves = await session.query(cwd, ["resolve", "-n", keep]);
    assert.ok(resolves.length, "Perforce scheduled the content resolve");
    assert.match(String(await run()), /resolv/i);
    assert.deepEqual(
      await session.query(cwd, ["resolve", "-n", keep]),
      resolves,
    );
    assert.equal(read("keep.txt"), saved);
    assert.equal(await raw(["describe", "-S", "-s", source]), reviewedShelf);
    assert.equal(
      await raw(["print", "-q", special + "@=" + source]),
      "author edit two\n",
    );
  } finally {
    session.pages.pick = originalPick;
    actions.confirmUnshelve = originalConfirm;
    session.report = originalReport;
    if (working.document.isDirty) {
      await v.window.showTextDocument(working.document);
      await v.commands.executeCommand("workbench.action.files.revert");
    }
    for (const change of ["default", target]) {
      if ((await session.query(cwd, ["opened", "-c", change, scope])).length)
        await raw(["revert", "-c", change, scope]);
    }
    await peer(["revert", "-c", source, scope]);
    await peer(["shelve", "-d", "-c", source]);
    await peer(["change", "-d", source]);
    await raw(["change", "-d", target]);
    await peer(["client", "-d", peerClient]);
  }
};
