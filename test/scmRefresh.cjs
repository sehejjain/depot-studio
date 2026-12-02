const assert = require("node:assert/strict");
const { AsyncLocalStorage } = require("node:async_hooks");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

async function checkDescriptionRefresh(api, cwd, id, counted, writes) {
  const { session, scm, changes, changeEditor } = api;
  const original = descriptions.draft;
  const updated = original
    .replace("submission message", "submission wording")
    .replace("between documents", "between editors");
  const subject = updated.split("\n")[0];
  assert.equal(original.slice(0, 31), updated.slice(0, 31));
  assert.notEqual(original.split("\n")[0], subject);
  assert.equal(updated.split(/\s+/).length, 50);

  // Run the command outside the extension so no in-process change event fires.
  const p4 = (args, input) =>
    execFileSync(session.exe, args, {
      cwd,
      input,
      encoding: "utf8",
      env: { ...process.env, PWD: cwd },
    });
  const serverForm = p4(["change", "-o", id]);
  const indent = (text) => "\t" + text.replaceAll("\n", "\n\t");
  assert.ok(serverForm.includes(indent(original)));
  await scm.refresh();
  changes.clear();
  const [shelved] = await changes.getChildren();
  const page = await changes.getChildren(shelved);
  const shelf = page.find((node) => node.value === id);
  assert.equal(shelf.tooltip.trim(), original);
  const children = await changes.getChildren(shelf);
  assert.ok(children.length > 0);
  const group = scm.groups.get(id);
  assert.equal(group.contextValue, "p4OwnedShelf");
  const groups = [...scm.groups];
  for (const [, g] of groups) counted.add(g);
  const writeCount = writes.length;
  const control = scm.control;
  const priorDraft = control.inputBox.value;
  const editor = await changeEditor.open(cwd, id);
  const doc = editor.document;
  const titleIndex = doc.getText().indexOf(original.split("\n")[0]);
  assert.notEqual(titleIndex, -1);
  const query = session.query;
  const reads = [];
  // Count only work from these calls. Native editor providers can run concurrently.
  const tracking = new AsyncLocalStorage();
  try {
    assert.ok(
      await editor.edit((edit) =>
        edit.insert(doc.positionAt(titleIndex), "Unapplied draft: "),
      ),
    );
    const unsavedForm = doc.getText();
    control.inputBox.value = descriptions.offline;
    p4(["change", "-i"], serverForm.replace(indent(original), indent(updated)));
    assert.ok(p4(["change", "-o", id]).includes(indent(updated)));

    session.query = function (dir, args, options) {
      if (tracking.getStore()) reads.push([dir, args]);
      return query.call(this, dir, args, options);
    };
    await tracking.run(true, async () => {
      const pending = scm.refreshDescriptions();
      const [rows, concurrent] = await Promise.all([
        pending,
        scm.refreshDescriptions(),
        changes.updatePendingDescriptions(session.connectionId, pending),
      ]);
      assert.ok(rows);
      assert.equal(concurrent, rows);
      assert.equal(rows.find((row) => row.change === id)?.desc.trim(), updated);
      const refreshedPage = await changes.getChildren(shelved);
      assert.equal(
        refreshedPage.find((node) => node.value === id),
        shelf,
      );
      assert.deepEqual(await changes.getChildren(shelf), children);
    });
    assert.deepEqual(reads, [
      [cwd, ["changes", "-l", "-s", "pending", "-c", session.info.clientName]],
    ]);
    assert.equal(group.label, "#" + id + " · Shelf · " + subject);
    assert.equal(shelf.label, "#" + id + " · " + subject);
    assert.equal(shelf.tooltip.trim(), updated);
    assert.deepEqual(
      [...scm.groups.keys()],
      groups.map(([key]) => key),
    );
    for (const [key, prior] of groups) assert.equal(scm.groups.get(key), prior);
    assert.equal(
      writes.length,
      writeCount,
      "A rename keeps SCM file rows intact",
    );
    assert.equal(scm.control, control);
    assert.equal(control.inputBox.value, descriptions.offline);
    assert.equal(doc.isDirty, true);
    assert.equal(doc.getText(), unsavedForm);
  } finally {
    session.query = query;
    control.inputBox.value = priorDraft;
    if (doc.isDirty) {
      await v.window.showTextDocument(doc);
      await v.commands.executeCommand("workbench.action.files.revert");
    }
  }
}

exports.checkScmRefresh = async function (api, cwd) {
  const { session, scm } = api;
  const raw = (args, input) => session.raw(cwd, args, { input });
  const file = path.join(cwd, "scm-refresh.txt");
  fs.writeFileSync(file, "Initial routing policy\n");
  await raw(["add", file]);
  await raw(["submit", "-d", descriptions.first, file]);
  const result = await raw(["change", "-i"], newChangeSpec(descriptions.draft));
  const id = result.match(/Change (\d{7}) created/)[1];
  await raw(["edit", "-c", id, file]);
  await scm.refresh();
  const group = scm.groups.get(id);
  const resource = () =>
    group.resourceStates.find((r) => r.resourceUri.fsPath === file);
  assert.equal(resource().contextValue, "p4Opened");
  const { command, arguments: args } = resource().command;
  const tab = v.window.tabGroups.activeTabGroup.activeTab;
  await v.commands.executeCommand(command, ...args, true);
  assert.equal(v.window.tabGroups.activeTabGroup.activeTab, tab);
  await v.commands.executeCommand(command, ...args, false);
  const input = v.window.tabGroups.activeTabGroup.activeTab.input;
  assert.ok(input instanceof v.TabInputTextDiff);
  const { original, modified } = input;
  assert.equal(JSON.parse(original.query).version, "#1");
  assert.equal(modified.toString(), v.Uri.file(file).toString());
  assert.equal(scm.provideFileDecoration(v.Uri.file(file)).badge, "M");

  const counted = new Set(scm.groups.values());
  const writes = [];
  const proto = Object.getPrototypeOf(group);
  const property = Object.getOwnPropertyDescriptor(proto, "resourceStates");
  Object.defineProperty(proto, "resourceStates", {
    ...property,
    set(rows) {
      if (counted.has(this)) writes.push(this.id);
      property.set.call(this, rows);
    },
  });
  const query = session.query;
  const calls = [];
  let holdPending;
  session.query = async function (dir, args, options) {
    const rows = await query.call(this, dir, args, options);
    if (args[0] === "changes" && args.includes("pending")) {
      calls.push("changes");
      if (holdPending) {
        const hold = holdPending;
        holdPending = undefined;
        await hold();
      }
    } else if (args[0] === "fstat" && args.includes("-Ro")) {
      calls.push("fstat");
    } else if (args.includes("describe") && args.includes("-S")) {
      calls.push("describe");
    }
    return rows;
  };
  let release,
    shelved = false;
  try {
    await Promise.all(Array.from({ length: 8 }, () => scm.refresh()));
    assert.deepEqual(calls.sort(), ["changes", "describe", "fstat"]);
    assert.deepEqual(
      writes,
      [],
      "unchanged groups keep their native resource states",
    );
    const generation = session.generation;
    await session.connect(cwd);
    await scm.refresh();
    assert.ok(session.generation > generation);
    assert.deepEqual(
      writes,
      [],
      "refreshing the same connection preserves the native resource groups",
    );

    const pendingRead = new Promise((resolve) => {
      holdPending = () =>
        new Promise((resume) => {
          release = resume;
          resolve();
        });
    });
    calls.length = 0;
    const refreshAndRead = async () => {
      await scm.refresh();
      return resource().contextValue;
    };
    const first = refreshAndRead();
    await pendingRead;
    await raw(["revert", "-c", id, file]);
    await raw(["delete", "-c", id, file]);
    const second = refreshAndRead();
    release();
    assert.deepEqual(await Promise.all([first, second]), [
      "p4Deleted",
      "p4Deleted",
    ]);
    assert.deepEqual(
      writes,
      [group.id],
      "only the changed resource group is republished",
    );
    assert.deepEqual(calls.sort(), [
      "changes",
      "changes",
      "describe",
      "fstat",
      "fstat",
    ]);
    assert.equal(scm.provideFileDecoration(v.Uri.file(file)).badge, "D");

    // A round trip to another connection can finish while the old scan is in flight.
    // Native menu handles from the earlier connection must expire even on returning.
    const other = fs.mkdtempSync(path.join(cwd, "refresh-client-"));
    const oldConnection = resource().p4Source.connectionId;
    const scanning = new Promise((started) => {
      holdPending = () =>
        new Promise((resume) => {
          release = resume;
          started();
        });
    });
    const outstanding = scm.refresh();
    await scanning;
    await session.connect(other);
    await session.connect(cwd);
    release();
    await outstanding;
    const fresh = scm.groups.get(id);
    assert.notEqual(fresh, group);
    assert.ok(session.connectionId > oldConnection);
    assert.equal(
      fresh.resourceStates.find((r) => r.resourceUri.fsPath === file).p4Source
        .connectionId,
      session.connectionId,
    );
    await raw(["shelve", "-c", id]);
    shelved = true;
    await checkDescriptionRefresh(api, cwd, id, counted, writes);
  } finally {
    release?.();
    session.query = query;
    Object.defineProperty(proto, "resourceStates", property);
    await raw(["revert", "-c", id, file]);
    if (shelved) await raw(["shelve", "-d", "-c", id]);
    await raw(["change", "-d", id]);
    await scm.refresh();
  }
  await require("./descriptionIdle.cjs").checkDescriptionIdle(api, cwd);
};
