const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions } = require("./changes.cjs");

exports.testBranchFlow = async function (api, cwd) {
  const { session, workspace } = api;
  const raw = (args, input) => session.raw(cwd, args, { input });
  const depot = "//depot/branch-flow-test";
  const left = depot + "/trunk";
  const right = depot + "/release";
  const filename = "policy.txt";
  const target = path.join(cwd, "branch-flow-test", "release", filename);
  const get = (parent) => workspace.getChildren(parent);
  const pick = (items, kind, value) => {
    const item = items.find(
      (entry) =>
        entry.kind === kind && (value === undefined || entry.value === value),
    );
    assert.ok(
      item,
      "Missing " + kind + " in " + items.map((entry) => entry.label).join(", "),
    );
    return item;
  };
  async function mapping(name, targetDepot, excluded = false) {
    const rows = [left + "/... " + targetDepot + "/..."];
    if (excluded)
      rows.push("-" + left + "/private/... " + targetDepot + "/private/...");
    await raw(
      ["branch", "-i"],
      "Branch: " +
        name +
        "\nOwner: " +
        session.info.userName +
        "\nView:\n\t" +
        rows.join("\n\t") +
        "\n",
    );
    workspace.clear();
    const branches = pick(await get(), "branches");
    return pick(await get(branches), "branch", name);
  }
  async function submit(filespec, description) {
    const output = await raw(["submit", "-d", description, filespec]);
    const match = output.match(/Change (\d{7}) submitted\./);
    assert.ok(match, output);
    workspace.clear();
    return match[1];
  }
  async function addSource(relative, text, description) {
    const file = path.join(cwd, "branch-flow-test", "trunk", relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    await raw(["add", file]);
    return submit(file, description);
  }
  async function nodes(branch, direction) {
    const flow = pick(await get(branch), "branch" + direction, branch.value);
    const children = await get(flow);
    return {
      changes: pick(children, "branchChanges" + direction, branch.value),
      preview: pick(children, "branchPreview" + direction, branch.value),
    };
  }
  async function checkWork(flow, change, destination, source, revision, text) {
    const outstanding = await get(flow.changes);
    assert.deepEqual(
      outstanding.map((item) => [item.kind, item.value]),
      [["change-submitted", change]],
    );
    const files = await get(flow.preview);
    assert.equal(files.length, 1);
    const item = pick(files, "integrationFile", destination + "/" + filename);
    assert.equal(item.label, filename);
    await v.commands.executeCommand(
      item.command.command,
      ...item.command.arguments,
    );
    const doc = v.window.activeTextEditor.document;
    assert.equal(doc.uri.scheme, "p4-revision");
    assert.deepEqual(JSON.parse(doc.uri.query), {
      cwd,
      depot: source + "/" + filename,
      version: "#" + revision,
    });
    assert.equal(doc.getText(), text);
    return { item, incoming: doc.uri };
  }
  async function assertDiff({ item, incoming }, baseVersion, baseText) {
    const input = v.window.tabGroups.activeTabGroup.activeTab?.input;
    assert.ok(input instanceof v.TabInputTextDiff, "opens a native text diff");
    assert.equal(
      input.modified.toString(),
      incoming.toString(),
      "right side uses the exact incoming revision",
    );
    assert.deepEqual(JSON.parse(input.original.query), {
      cwd,
      depot: item.value,
      version: baseVersion,
    });
    assert.equal(
      (await v.workspace.openTextDocument(input.original)).getText(),
      baseText,
    );
  }

  const branch = await mapping("branch-flow-test-mapping", right, true);
  const forward = await nodes(branch, "Forward");
  const reverse = await nodes(branch, "Reverse");
  const sourceText = "Route new traffic through the primary pool.\n";
  const first = await addSource(filename, sourceText, descriptions.first);
  await addSource(
    "private/notes.txt",
    "Internal routing notes.\n",
    descriptions.second,
  );
  const opened = () => session.query(cwd, ["opened"]);
  const before = await opened();
  const firstPreview = await checkWork(
    forward,
    first,
    right,
    left,
    1,
    sourceText,
  );
  const originalQuery = session.query;
  let previewOnly;
  try {
    session.query = async function (dir, args, options) {
      const rows = await originalQuery.call(this, dir, args, options);
      if (
        args[0] !== "integrate" ||
        !args.includes("-n") ||
        !args.includes(branch.value)
      )
        return rows;
      return rows.map(({ clientFile, workRev, ...rest }) => rest);
    };
    previewOnly = pick(
      await get(forward.preview),
      "integrationFile",
      firstPreview.item.value,
    );
  } finally {
    session.query = originalQuery;
  }
  assert.equal(previewOnly.contextValue, "integrationPreviewOnly");
  assert.equal(firstPreview.item.contextValue, "integrationFile");
  await v.commands.executeCommand(
    "p4Workbench.compareIntegration",
    previewOnly,
  );
  await assertDiff(
    { item: previewOnly, incoming: firstPreview.incoming },
    "",
    "",
  );
  assert.deepEqual(
    await opened(),
    before,
    "preview opens no files in Perforce",
  );
  assert.equal(
    fs.existsSync(target),
    false,
    "preview leaves the target unsynced",
  );

  await raw(["integrate", "-b", branch.value]);
  await submit(right + "/...", descriptions.main);
  for (const section of [
    forward.changes,
    forward.preview,
    reverse.changes,
    reverse.preview,
  ]) {
    const entries = await get(section);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, "note");
    assert.match(
      String(entries[0].label),
      /no |nothing|up.to.date|already integrated/i,
    );
  }

  const releaseText = "Route retries through the secondary pool.\n";
  await raw(["edit", target]);
  fs.writeFileSync(target, releaseText);
  const update = await submit(right + "/" + filename, descriptions.draft);
  const reversePreview = await checkWork(
    reverse,
    update,
    left,
    right,
    2,
    releaseText,
  );
  await v.commands.executeCommand(
    "p4Workbench.compareIntegration",
    reversePreview.item,
  );
  await assertDiff(reversePreview, "#1", sourceText);

  await raw(["delete", target]);
  await submit(right + "/" + filename, descriptions.offline);
  const deleted = pick(
    await get(reverse.preview),
    "integrationFile",
    left + "/" + filename,
  );
  const beforeDeletePreview = await opened();
  await v.commands.executeCommand(
    deleted.command.command,
    ...deleted.command.arguments,
  );
  const removed = reversePreview.incoming.with({
    query: JSON.stringify({
      cwd,
      depot: right + "/" + filename,
      version: "#3",
    }),
  });
  await assertDiff({ item: deleted, incoming: removed }, "#1", sourceText);
  assert.equal((await v.workspace.openTextDocument(removed)).getText(), "");
  assert.deepEqual(
    await opened(),
    beforeDeletePreview,
    "reading an incoming removal leaves the target unopened",
  );

  const outside = await mapping(
    "branch-flow-test-unmapped",
    "//product/main/branch-flow-target",
  );
  const unmapped = await nodes(outside, "Forward");
  const diagnostics = await get(unmapped.preview);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0].kind, "note");
  assert.match(
    String(diagnostics[0].label),
    /client.*view|workspace.*map|unmapped/i,
  );
};
