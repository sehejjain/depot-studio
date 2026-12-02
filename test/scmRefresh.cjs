const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions, newChangeSpec } = require("./changes.cjs");

exports.checkScmRefresh = async function (api, cwd) {
  const { session, scm } = api;
  const raw = (args, input) => session.raw(cwd, args, { input });
  const file = path.join(cwd, "scm-refresh.txt");
  fs.writeFileSync(file, "Initial routing policy\n");
  await raw(["add", file]);
  await raw(["submit", "-d", descriptions.first, file]);
  const result = await raw(["change", "-i"], newChangeSpec(descriptions.shelf));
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
  let release;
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
  } finally {
    release?.();
    session.query = query;
    Object.defineProperty(proto, "resourceStates", property);
    await raw(["revert", "-c", id, file]);
    await raw(["change", "-d", id]);
    await scm.refresh();
  }
};
