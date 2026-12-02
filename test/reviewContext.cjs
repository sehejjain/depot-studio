const assert = require("node:assert/strict");
const path = require("node:path");
const v = require("vscode");

exports.checkReviewContext = async function (api, cwd) {
  const { session, workspace } = api;
  const tool = "p4Workbench_readReviewContext";
  const invoke = () =>
    v.lm.invokeTool(tool, { input: {}, toolInvocationToken: undefined });
  const clear = () =>
    v.commands.executeCommand("p4Workbench.clearReviewContext");
  const mapping = "branch-flow-test-mapping";
  const base = "//depot/branch-flow-test";
  const expected = {
    kind: "branchIntegration",
    mapping,
    direction: "reverse",
    source: { depotFile: base + "/release/policy.txt", revision: "#3" },
    target: { depotFile: base + "/trunk/policy.txt" },
    action: "delete",
  };
  async function child(parent, kind, value) {
    const rows = await workspace.getChildren(parent);
    const item = rows.find(
      (r) => r.kind === kind && (value === undefined || r.value === value),
    );
    assert.ok(item, "Missing " + kind);
    return item;
  }
  async function checkPinned() {
    const result = await invoke();
    assert.equal(result.content.length, 1);
    assert.ok(result.content[0] instanceof v.LanguageModelTextPart);
    // Exact equality also detects newly exposed file contents or connection metadata.
    assert.deepEqual(JSON.parse(result.content[0].value), expected);
  }

  // branchFlow.cjs leaves a pending reverse integration of the release-side deletion.
  const branches = await child(undefined, "branches");
  const branch = await child(branches, "branch", mapping);
  const reverse = await child(branch, "branchReverse");
  const preview = await child(reverse, "branchPreviewReverse");
  const item = await child(
    preview,
    "integrationFile",
    expected.target.depotFile,
  );
  const pin = () =>
    v.commands.executeCommand("p4Workbench.pinReviewContext", item);

  await clear();
  await assert.rejects(invoke, "browsing a preview grants no tool access");
  const active = v.window.tabGroups.activeTabGroup.activeTab;
  await pin();
  assert.equal(
    v.window.tabGroups.activeTabGroup.activeTab,
    active,
    "pinning keeps the active editor",
  );
  const original = { ...item.incoming };
  try {
    Object.assign(item.incoming, {
      source: "//depot/other/file",
      endFromRev: "99",
      action: "edit",
    });
    // No CLI request is required to read the snapshot that the user pinned.
    const query = session.query,
      raw = session.raw;
    const calls = [];
    try {
      session.query = function (dir, args, options) {
        calls.push(args[0]);
        return query.call(this, dir, args, options);
      };
      session.raw = function (dir, args, options) {
        calls.push(args[0]);
        return raw.call(this, dir, args, options);
      };
      await checkPinned();
    } finally {
      session.query = query;
      session.raw = raw;
    }
    assert.deepEqual(calls, [], "the tool reads only the pinned snapshot");
    assert.equal(
      v.window.tabGroups.activeTabGroup.activeTab,
      active,
      "tool reads keep the active editor",
    );
    await v.window.showTextDocument(v.Uri.file(path.join(cwd, "timeouts.ts")));
    await checkPinned();
    const inspection = await v.commands.executeCommand(
      "p4Workbench.showReviewContext",
    );
    assert.equal(inspection.document.uri.scheme, "p4-review-context");
    assert.deepEqual(JSON.parse(inspection.document.getText()), expected);
  } finally {
    Object.assign(item.incoming, original);
    await clear();
  }
  await assert.rejects(invoke, "clearing the pin revokes tool access");
  await pin();
  await checkPinned();
  await session.connect(cwd);
  await assert.rejects(
    invoke,
    "reconnecting revokes the previous session's pin",
  );
  const editor = await v.window.showTextDocument(
    v.Uri.file(path.join(cwd, "timeouts.ts")),
  );
  editor.selection = new v.Selection(1, 0, 1, 0);
  const selection = await v.commands.executeCommand(
    "p4Workbench.pinReviewContext",
  );
  try {
    assert.equal(selection.kind, "lineOrigins");
    assert.equal(selection.depotFile, "//depot/timeouts.ts");
    assert.equal(selection.includedLines, 1);
    assert.deepEqual(JSON.parse((await invoke()).content[0].value), selection);
  } finally {
    await clear();
  }
};
