const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.testChangelistActions = async function ({ session, scm }, cwd) {
  const raw = (args, input) => session.raw(cwd, args, { input });
  const create = async (description) =>
    (await raw(["change", "-i"], newChangeSpec(description))).match(
      /Change (\d+)/,
    )[1];
  const id = await create(descriptions.first);
  const other = await create(descriptions.alternate);
  const local = path.join(cwd, "rename-changelist.txt");
  fs.writeFileSync(local, "shelf fixture\n");
  await raw(["add", "-c", id, local]);
  await raw(["shelve", "-c", id]);
  const config = v.workspace.getConfiguration("p4Workbench", v.Uri.file(cwd));
  const folderOrder = config.inspect("changelistOrder")?.workspaceFolderValue;
  const originalOrder = config.inspect("changelistOrder")?.workspaceValue;
  const priorInput = session.pages.input;
  const report = session.report;
  let error;
  session.report = (e) => {
    error = e;
  };
  const invoke = async () => {
    error = undefined;
    await v.commands.executeCommand(
      "p4Workbench.renameChangelist",
      scm.groups.get(id),
    );
  };
  try {
    for (const order of ["ascending", "descending"]) {
      await config.update(
        "changelistOrder",
        order,
        v.ConfigurationTarget.Workspace,
      );
      await scm.refresh();
      const ids = [...scm.groups.keys()];
      assert.equal(ids.shift(), "default");
      const expected = [...ids].sort((a, b) =>
        order === "ascending" ? +a - +b : +b - +a,
      );
      assert.deepEqual(ids, expected);
      assert.ok(ids.includes(other));
    }
    if (v.workspace.workspaceFolders.length > 1) {
      await config.update(
        "changelistOrder",
        "ascending",
        v.ConfigurationTarget.WorkspaceFolder,
      );
      await scm.refresh();
      const ids = [...scm.groups.keys()].slice(1);
      assert.deepEqual(
        ids,
        [...ids].sort((a, b) => +a - +b),
      );
      await config.update(
        "changelistOrder",
        undefined,
        v.ConfigurationTarget.WorkspaceFolder,
      );
      await scm.refresh();
      const restored = [...scm.groups.keys()].slice(1);
      assert.deepEqual(
        restored,
        [...restored].sort((a, b) => +b - +a),
      );
    }
    const group = scm.groups.get(id);
    assert.match(group.label, new RegExp("^#" + id + " · Shelf · "));
    assert.ok(!scm.groups.get(other).label.includes(" · Shelf · "));
    assert.deepEqual(scm.shelfTarget(group), {
      change: id,
      connectionId: session.connectionId,
    });
    const leaf = group.resourceStates.find(
      (r) => r.contextValue === "p4Shelved",
    );
    assert.equal(scm.shelfTarget(leaf).depot, "//depot/rename-changelist.txt");
    assert.throws(() => scm.shelfTarget(scm.groups.get(other)), /shelf/i);

    const form = () => raw(["change", "-o", id]);
    const original = await form();
    const subject = descriptions.first.split("\n")[0];
    const updated = subject.replace("Document", "Recheck");
    session.pages.input = async (options) => {
      assert.equal(options.value, subject);
      return updated;
    };
    await invoke();
    assert.ifError(error);
    const normalized = (text) => text.replace(/^Date:.*\r?$/m, "Date:");
    assert.equal(
      normalized(await form()),
      normalized(original.replace(subject, updated)),
    );
    session.pages.input = async () => {
      await raw(["change", "-i"], (await form()).replace(updated, subject));
      return updated.replace("Recheck", "Describe");
    };
    await invoke();
    assert.match(error?.message, /changed/i);
    assert.equal(normalized(await form()), normalized(original));
    session.pages.input = async () => undefined;
    await invoke();
    assert.ifError(error);
    assert.equal(normalized(await form()), normalized(original));
  } finally {
    if (v.workspace.workspaceFolders.length > 1)
      await config.update(
        "changelistOrder",
        folderOrder,
        v.ConfigurationTarget.WorkspaceFolder,
      );
    session.pages.input = priorInput;
    session.report = report;
    await config.update(
      "changelistOrder",
      originalOrder,
      v.ConfigurationTarget.Workspace,
    );
    await scm.refresh();
  }
};
