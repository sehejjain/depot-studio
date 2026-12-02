const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const {
  descriptions,
  newChangeSpec,
  assertTestChange,
} = require("./changes.cjs");

exports.checkShelfReview = async function (api, file) {
  const cwd = path.dirname(file.fsPath);
  const directory = fs.mkdtempSync(path.join(cwd, "shelf-replacement-"));
  const disk = (name) => path.join(directory, name);
  const depot = (name) => "//depot/" + path.basename(directory) + "/" + name;
  const write = (name, text) => fs.writeFileSync(disk(name), text);
  const raw = (args, input) => api.session.raw(cwd, args, { input });
  const query = (args) => api.session.query(cwd, args);

  write("shared.txt", "submitted\n");
  write("deleted.txt", "submitted then deleted\n");
  await raw(["add", disk("shared.txt"), disk("deleted.txt")]);
  await raw(["submit", "-d", descriptions.first, depot("...")]);

  const created = await raw(
    ["change", "-i"],
    newChangeSpec(descriptions.shelf),
  );
  const id = created.match(/Change (\d+) created/)[1];
  const [spec] = await query(["change", "-o", id]);
  assertTestChange({ change: spec.Change, desc: spec.Description });
  const shelfText = (name) => raw(["print", "-q", depot(name) + "@=" + id]);
  async function membership() {
    const [row] = await query(["describe", "-S", "-s", id]);
    return Object.entries(row)
      .filter(([key]) => /^depotFile\d+$/.test(key))
      .map(([key, value]) => [
        path.posix.basename(value),
        row["action" + key.slice(9)],
      ])
      .sort(([a], [b]) => a.localeCompare(b));
  }
  const originalConfirm = api.actions.confirmShelfReplacement;
  let review;
  async function expectDiff(name, before, after) {
    await review.diff(depot(name));
    const tab = v.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(
      tab?.input instanceof v.TabInputTextDiff,
      "Opens a native text diff for " + name,
    );
    try {
      const sides = await Promise.all(
        [tab.input.original, tab.input.modified].map((uri) =>
          v.workspace.openTextDocument(uri).then((doc) => doc.getText()),
        ),
      );
      assert.deepEqual(sides, [before, after], name);
    } finally {
      await v.window.tabGroups.close(tab);
    }
  }
  try {
    await raw(["edit", "-c", id, disk("shared.txt")]);
    write("shared.txt", "shelved bytes\n");
    await raw(["delete", "-c", id, disk("deleted.txt")]);
    write("leaving.txt", "shelved addition\n");
    await raw(["add", "-c", id, disk("leaving.txt")]);
    await raw(["shelve", "-c", id]);
    const originalMembers = await membership();

    await raw(["revert", "-c", id, disk("leaving.txt")]);
    write(
      "leaving.txt",
      "unopened workspace bytes must not appear in the diff\n",
    );
    write("entering.txt", "new addition\n");
    await raw(["add", "-c", id, disk("entering.txt")]);
    write("shared.txt", "pending bytes\n");
    const originalPick = api.session.pages.pick;
    try {
      api.session.pages.pick = async (choices) => {
        const expected = await query([
          "changes",
          "-s",
          "shelved",
          "-u",
          spec.User,
          "-c",
          spec.Client,
        ]);
        assert.deepEqual(
          choices.map((choice) => choice.id).sort(),
          expected.map((row) => row.change).sort(),
        );
        return choices.find((choice) => choice.id === id);
      };
      review = await v.commands.executeCommand("p4Workbench.replaceShelf");
      assert.ok(review);
    } finally {
      api.session.pages.pick = originalPick;
    }
    const rows = await review.refresh();
    const actions = rows
      .map((row) => [
        path.posix.basename(row.depot),
        row.before?.action,
        row.after?.action,
      ])
      .sort(([a], [b]) => a.localeCompare(b));
    assert.deepEqual(actions, [
      ["deleted.txt", "delete", "delete"],
      ["entering.txt", undefined, "add"],
      ["leaving.txt", "add", undefined],
      ["shared.txt", "edit", "edit"],
    ]);

    await expectDiff("shared.txt", "shelved bytes\n", "pending bytes\n");
    await expectDiff("entering.txt", "", "new addition\n");
    await expectDiff("leaving.txt", "shelved addition\n", "");
    await assert.rejects(review.diff(depot("deleted.txt")));
    fs.unlinkSync(disk("entering.txt"));
    await assert.rejects(review.diff(depot("entering.txt")));
    write("entering.txt", "new addition\n");
    await review.refresh();

    let enter, answer;
    const entered = new Promise((resolve) => {
      enter = resolve;
    });
    api.actions.confirmShelfReplacement = async (change) => {
      assert.equal(change, id);
      enter();
      return new Promise((resolve) => {
        answer = resolve;
      });
    };
    const cancelled = review.replace();
    await Promise.race([
      entered,
      cancelled.then(() => assert.fail("Replacement skipped confirmation")),
    ]);
    try {
      assert.equal(
        await review.replace(),
        false,
        "A second click cannot overlap confirmation",
      );
    } finally {
      answer(false);
    }
    assert.equal(await cancelled, false);
    assert.deepEqual(await membership(), originalMembers);
    assert.equal(await shelfText("shared.txt"), "shelved bytes\n");

    api.actions.confirmShelfReplacement = async () => true;
    const editor = await v.window.showTextDocument(
      v.Uri.file(disk("shared.txt")),
    );
    try {
      assert.ok(
        await editor.edit((edit) =>
          edit.insert(new v.Position(0, 0), "unsaved "),
        ),
      );
      await assert.rejects(review.replace());
      assert.equal(
        editor.document.isDirty,
        true,
        "Blocked replacement preserves unsaved edits",
      );
      assert.equal(await shelfText("shared.txt"), "shelved bytes\n");
    } finally {
      await v.window.showTextDocument(editor.document);
      await v.commands.executeCommand("workbench.action.files.revert");
    }
    const stamp = new Date("2025-01-01T00:00:00Z");
    fs.utimesSync(disk("shared.txt"), stamp, stamp);
    await review.refresh();

    api.actions.confirmShelfReplacement = async () => {
      write("shared.txt", "altered bytes\n");
      fs.utimesSync(disk("shared.txt"), stamp, stamp);
      return true;
    };
    await assert.rejects(review.replace());
    assert.deepEqual(await membership(), originalMembers);
    assert.equal(await shelfText("shared.txt"), "shelved bytes\n");
    await review.refresh();

    api.actions.confirmShelfReplacement = async () => {
      await raw(["reopen", "-c", "default", disk("entering.txt")]);
      return true;
    };
    await assert.rejects(review.replace(), /changed/);
    assert.deepEqual(await membership(), originalMembers);
    await raw(["reopen", "-c", id, disk("entering.txt")]);
    await review.refresh();

    await review.diff(depot("shared.txt"));
    const oldDiff = v.window.tabGroups.activeTabGroup.activeTab;
    assert.ok(oldDiff?.input instanceof v.TabInputTextDiff);
    api.actions.confirmShelfReplacement = async () => {
      await raw(["shelve", "-f", "-c", id, depot("shared.txt")]);
      return true;
    };
    await assert.rejects(review.replace());
    assert.deepEqual(
      await membership(),
      originalMembers,
      "External shelf update retains the leaving file",
    );
    assert.equal(await shelfText("shared.txt"), "altered bytes\n");
    await assert.rejects(review.diff(depot("shared.txt")), /changed/);
    write("shared.txt", "reviewed final bytes\n");
    await review.refresh();
    try {
      await expectDiff(
        "shared.txt",
        "altered bytes\n",
        "reviewed final bytes\n",
      );
    } finally {
      await v.window.tabGroups.close(oldDiff);
    }

    api.actions.confirmShelfReplacement = async () => true;
    await review.replace();
    assert.deepEqual(await membership(), [
      ["deleted.txt", "delete"],
      ["entering.txt", "add"],
      ["shared.txt", "edit"],
    ]);
    assert.equal(await shelfText("entering.txt"), "new addition\n");
    assert.equal(await shelfText("shared.txt"), "reviewed final bytes\n");
  } finally {
    api.actions.confirmShelfReplacement = originalConfirm;
    review?.panel.dispose();
    if ((await query(["opened", "-c", id])).some((row) => row.depotFile))
      await raw(["revert", "-c", id, depot("...")]);
    const [shelf] = await query(["describe", "-S", "-s", id]);
    if (shelf?.depotFile0) await raw(["shelve", "-d", "-c", id]);
    await raw(["change", "-d", id]);
  }
};
