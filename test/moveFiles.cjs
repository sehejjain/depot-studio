const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.testMoveFiles = async function (api, cwd) {
  const { session, scm } = api;
  const raw = (args, input) => session.raw(cwd, args, { input });
  const query = (args) => session.query(cwd, args);
  const create = async (description) =>
    (await raw(["change", "-i"], newChangeSpec(description))).match(
      /Change (\d{7})/,
    )[1];
  const seed = await create(descriptions.first);
  const source = await create(descriptions.shelf);
  const target = await create(descriptions.draft);
  const folder = path.join(cwd, "move-selection");
  fs.mkdirSync(folder, { recursive: true });
  const disk = (name) => path.join(folder, name);
  const depot = (name) => "//depot/move-selection/" + name;
  const specialName = "entry @#%.txt",
    special = depot("entry %40%23%25.txt");
  const before = depot("before.txt"),
    after = depot("after.txt");
  const obsolete = depot("obsolete.txt"),
    add = depot("added.txt"),
    other = depot("untouched.txt");
  for (const name of [
    specialName,
    "before.txt",
    "obsolete.txt",
    "untouched.txt",
  ])
    fs.writeFileSync(disk(name), "base\n");
  await raw([
    "add",
    "-f",
    "-c",
    seed,
    ...[specialName, "before.txt", "obsolete.txt", "untouched.txt"].map(disk),
  ]);
  await raw(["submit", "-c", seed]);
  await raw(["edit", "-c", source, special, before, other]);
  await raw(["move", "-c", source, before, after]);
  await raw(["delete", "-c", source, obsolete]);
  fs.writeFileSync(disk("added.txt"), "added\n");
  await raw(["add", "-c", source, add]);
  fs.writeFileSync(disk(specialName), "shelved version\n");
  await raw(["shelve", "-c", source]);
  fs.writeFileSync(disk(specialName), "working version\n");
  const editor = await v.window.showTextDocument(v.Uri.file(disk(specialName)));
  await editor.edit((builder) =>
    builder.insert(new v.Position(0, 0), "unsaved "),
  );
  const beforeEdit = editor.document.getText();
  const shelf = await raw(["describe", "-S", "-s", source]);
  const shelfBytes = await raw(["print", "-q", special + "@=" + source]);
  const membership = async (file) =>
    (await query(["fstat", "-Ro", "-T", "change", file]))[0]?.change;
  const getStates = async (id, ...files) => {
    await scm.refresh();
    const group = scm.groups.get(id);
    return files.map((file) => {
      const state = group?.resourceStates.find(
        (r) => r.p4Source?.depotFile === file,
      );
      assert.ok(state, file + " is listed under " + id);
      return state;
    });
  };
  const select = session.pages.pick,
    report = session.report;
  let error,
    pickTarget = target,
    review;
  session.report = (e) => {
    error = e;
  };
  session.pages.pick = async (choices, opts) => {
    if (!opts.canPickMany) return choices.find((c) => c.id === pickTarget);
    return review(choices, opts);
  };
  async function run(states) {
    error = undefined;
    await v.commands.executeCommand("p4Workbench.moveFiles", ...states);
    return error;
  }
  try {
    const states = await getStates(source, special, before, obsolete, add);
    const shelved = scm.groups
      .get(source)
      .resourceStates.find((row) => row.contextValue === "p4Shelved");
    assert.ok(shelved);
    assert.match(String(await run([states[0], shelved])), /only opened files/);
    const movedElsewhere = {
      ...states[0],
      p4Source: { ...states[0].p4Source, change: "default" },
    };
    assert.match(
      String(await run([movedElsewhere, states[0]])),
      /selected files changed/i,
    );
    const oldConnection = {
      ...states[0],
      p4Source: { ...states[0].p4Source, connectionId: -1 },
    };
    assert.match(String(await run([oldConnection])), /selected files changed/i);
    review = (choices) => {
      const rename = choices.find((c) => c.label.includes(before));
      assert.ok(rename?.label.includes(after));
      assert.ok(rename.description.includes("paired move/add"));
      assert.ok(
        choices.every(
          (c) =>
            c.description.includes("#" + source) &&
            c.description.includes("#" + target),
        ),
      );
      return undefined;
    };
    assert.equal(await run(states), undefined);
    assert.equal(
      await membership(special),
      source,
      "Cancel preserves the original change",
    );
    await session.connect(cwd);
    review = (choices) => choices;
    assert.equal(await run(states), undefined);
    for (const f of [special, before, after, obsolete, add])
      assert.equal(await membership(f), target);
    assert.equal(await membership(other), source);
    assert.equal(editor.document.getText(), beforeEdit);
    assert.ok(editor.document.isDirty);
    assert.equal(
      fs.readFileSync(disk(specialName), "utf8"),
      "working version\n",
    );
    assert.equal(fs.readFileSync(disk("after.txt"), "utf8"), "base\n");
    assert.equal(fs.existsSync(disk("before.txt")), false);
    assert.equal(fs.existsSync(disk("obsolete.txt")), false);
    assert.equal(await raw(["describe", "-S", "-s", source]), shelf);
    assert.equal(
      await raw(["print", "-q", special + "@=" + source]),
      shelfBytes,
    );
    assert.match(String(await run(states)), /selected files changed/i);

    pickTarget = "default";
    assert.equal(await run(await getStates(target, add)), undefined);
    assert.equal(await membership(add), "default");

    review = async (choices) => {
      await raw(["reopen", "-c", source, obsolete]);
      return choices;
    };
    assert.match(
      String(await run(await getStates(target, special, obsolete))),
      /selected files changed/i,
    );
    assert.equal(await membership(special), target);
    review = async (choices) => {
      await raw(["revert", "-k", other]);
      return choices;
    };
    assert.match(
      String(await run(await getStates(source, other, obsolete))),
      /selected files changed/i,
    );
    assert.equal(await membership(obsolete), source);
    review = async (choices) => {
      await session.connect(cwd);
      return choices;
    };
    assert.match(
      String(await run(await getStates(target, special))),
      /connection changed/i,
    );
    pickTarget = await create(descriptions.offline);
    review = async (choices) => {
      await raw(["change", "-d", pickTarget]);
      return choices;
    };
    assert.match(
      String(await run(await getStates(target, special))),
      /unknown|destination/i,
    );
    assert.equal(await membership(special), target);
    pickTarget = "default";

    const rows = await getStates(target, special, after);
    const originalQuery = session.query;
    let refreshes = 0;
    const listener = session.changed.event(() => refreshes++);
    review = (choices) => choices;
    try {
      session.query = async function (dir, args, options) {
        if (args.includes("reopen")) {
          await raw(["reopen", "-c", "default", special]);
          throw new Error("Simulated connection loss after one real reopen");
        }
        return originalQuery.call(this, dir, args, options);
      };
      assert.match(
        String(await run(rows)),
        /Check Source Control before retrying/,
      );
      assert.ok(refreshes > 0);
      assert.equal(await membership(special), "default");
      assert.equal(await membership(after), target);
    } finally {
      session.query = originalQuery;
      listener.dispose();
    }
  } finally {
    session.pages.pick = select;
    session.report = report;
  }
};
