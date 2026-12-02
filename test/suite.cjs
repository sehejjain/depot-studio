const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const {
  descriptions,
  newChangeSpec,
  assertTestChange,
} = require("./changes.cjs");

exports.run = async function () {
  const ext = v.extensions.getExtension("sehejjain.p4-workbench");
  assert.ok(ext, "Packaged extension is discoverable");
  assert.equal(ext.packageJSON.displayName, "P4 Workbench");
  if (process.env.P4_WORKBENCH_INSTALLED)
    assert.ok(ext.extensionPath.includes("extensions"), "Loads installed VSIX");
  const api = await ext.activate();
  const commands = new Set(await v.commands.getCommands(true));
  for (const contribution of ext.packageJSON.contributes.commands) {
    assert.ok(contribution.command.startsWith("p4Workbench."));
    assert.ok(commands.has(contribution.command), contribution.command);
  }
  const file = v.Uri.file(process.env.P4_WORKBENCH_TEST_FILE);
  const cwd = path.dirname(file.fsPath),
    cl = process.env.P4_WORKBENCH_TEST_CL;
  const firstCl = process.env.P4_WORKBENCH_TEST_FIRST_CL;
  const secondCl = process.env.P4_WORKBENCH_TEST_SECOND_CL;
  const token = new v.CancellationTokenSource();
  await api.startup;
  await require("./connection.cjs").testConnection(api, cwd);
  assert.equal(
    api.session.cwd,
    cwd,
    "Trusted first launch connects without a saved directory",
  );
  await api.scm.refresh();
  assert.ok(
    api.scm.groups.has(cl),
    "Native SCM is populated before manual Connect",
  );
  assert.equal(api.session.info.clientName, "workbench-test");
  const sections = ext.packageJSON.contributes.views.scm;
  assert.deepEqual(
    sections.map((v) => v.id),
    [
      "p4Workbench.workspaceHub",
      "p4Workbench.lineOrigin",
      "p4Workbench.timeLapseView",
      "p4Workbench.fileHistory",
      "p4Workbench.changes",
      "p4Workbench.workspace",
    ],
  );
  const categories = await api.changes.getChildren();
  await require("./fileHistory.cjs").checkFileHistory(api, file);
  await require("./changeSearch.cjs").checkChangeSearch(
    file,
    api.session.pages,
  );
  assert.deepEqual(
    categories.map((c) => c.kind),
    ["shelved", "submitted"],
  );
  assert.equal(
    categories[1].collapsibleState,
    v.TreeItemCollapsibleState.Expanded,
  );
  await api.scm.refresh();
  const group = api.scm.groups.get(cl),
    def = api.scm.groups.get("default");
  assert.equal(def.resourceStates.length, 0);
  assert.ok(group.label.includes(descriptions.shelf.split("\n")[0]));
  assert.ok(group.label.startsWith("#" + cl));
  assert.equal(api.scm.changeId(group), cl);
  const rows = group.resourceStates;
  assert.deepEqual(rows.map((r) => r.contextValue).sort(), [
    "p4Opened",
    "p4Opened",
    "p4Shelved",
    "p4Shelved",
  ]);
  assert.equal(new Set(rows.map((r) => r.resourceUri.toString())).size, 4);
  const shelfSample = rows.find(
    (r) =>
      r.contextValue === "p4Shelved" &&
      path.posix.basename(r.resourceUri.path) === "sample.txt",
  );
  assert.ok(shelfSample);
  const originalSelection = api.actions.unshelveSelected;
  const originalChange = api.actions.change;
  const requests = [];
  try {
    api.actions.unshelveSelected = (...args) => {
      requests.push(args);
    };
    api.actions.change = (...args) => {
      requests.push(args);
    };
    await v.commands.executeCommand(
      "p4Workbench.unshelveSelected",
      shelfSample,
    );
    await v.commands.executeCommand("p4Workbench.unshelveSelected", group);
    await v.commands.executeCommand("p4Workbench.unshelve", group);
    assert.deepEqual(requests, [
      [cl, "//depot/sample.txt"],
      [cl, undefined],
      ["unshelve", cl],
    ]);
  } finally {
    api.actions.unshelveSelected = originalSelection;
    api.actions.change = originalChange;
  }

  assert.equal(shelfSample.resourceUri.path, "/Shelved/depot/sample.txt");
  assert.equal(
    api.scm.provideFileDecoration(shelfSample.resourceUri).badge,
    "S",
  );
  assert.match(shelfSample.decorations.tooltip, /shelved/i);
  await v.commands.executeCommand(
    shelfSample.command.command,
    ...shelfSample.command.arguments,
    true, // Native SCM appends preserveFocus to custom commands.
  );
  const shelfTab = v.window.tabGroups.activeTabGroup.activeTab;
  const shelfDiff = shelfTab?.input;
  assert.ok(shelfDiff instanceof v.TabInputTextDiff);
  assert.equal(
    shelfDiff.modified.toString(),
    shelfSample.resourceUri.toString(),
  );
  assert.deepEqual(
    [shelfDiff.original, shelfDiff.modified].map(
      (uri) => JSON.parse(uri.query).version,
    ),
    ["#2", "@=" + cl],
  );
  assert.equal(
    (await v.workspace.openTextDocument(shelfDiff.modified)).getText(),
    "shelved line\nkeep this line\n",
  );
  await v.window.tabGroups.close(shelfTab);
  await v.commands.executeCommand("p4Workbench.shelfWorking", shelfSample);
  const workingTab = v.window.tabGroups.activeTabGroup.activeTab;
  assert.ok(workingTab.input instanceof v.TabInputTextDiff);
  assert.equal(workingTab.input.modified.fsPath, file.fsPath);
  assert.equal(JSON.parse(workingTab.input.original.query).version, "@=" + cl);
  await v.window.tabGroups.close(workingTab);
  const shelf = (await api.changes.getChildren(categories[0])).find(
    (n) => n.value === cl,
  );
  assert.ok(shelf);
  assert.equal(shelf.tooltip.trim(), descriptions.shelf);
  assert.equal(shelf.command, undefined);
  assert.equal(shelf.collapsibleState, v.TreeItemCollapsibleState.Collapsed);
  const shelfFiles = await api.changes.getChildren(shelf);
  const entry = shelfFiles.find((n) => n.value === "//depot/sample.txt");
  assert.ok(entry);
  await v.commands.executeCommand(
    entry.command.command,
    ...entry.command.arguments,
  );
  const tabs = () => v.window.tabGroups.all.flatMap((g) => g.tabs);
  assert.ok(
    tabs().some(
      (t) =>
        t.input instanceof v.TabInputTextDiff &&
        t.input.modified.scheme === "p4-revision",
    ),
  );
  assert.ok(!tabs().some((t) => t.input instanceof v.TabInputWebview));
  await v.commands.executeCommand("p4Workbench.shelfWorking", entry);
  assert.ok(
    tabs().some(
      (t) =>
        t.input instanceof v.TabInputTextDiff &&
        t.input.modified.fsPath === file.fsPath,
    ),
  );
  await v.commands.executeCommand("p4Workbench.compareChange", shelf);
  assert.ok(!tabs().some((t) => t.input instanceof v.TabInputWebview));
  const control = api.scm.control;
  assert.equal(control.inputBox.visible, false);
  assert.equal(def.hideWhenEmpty, true);
  assert.equal(api.scm.provideFileDecoration(file).badge, "M");
  assert.match(api.scm.provideFileDecoration(file).tooltip, /Synced #2/);
  assert.equal(api.scm.provideFileDecoration(entry.resourceUri).badge, "M");
  assert.equal(await api.fileSync.update(file), "Synced #2");
  assert.equal(api.fileSync.item.command.arguments[0].fsPath, file.fsPath);
  assert.equal(control.acceptInputCommand.command, "p4Workbench.submitDefault");
  const draft = descriptions.draft;
  control.inputBox.value = draft;
  await api.scm.submitDefault(
    {
      change: async (action, id, message) => {
        assert.deepEqual([action, id, message], ["submit", "default", draft]);
        return undefined;
      },
    },
    control,
  );
  assert.equal(control.inputBox.value, draft, "cancel keeps the SCM draft");
  await api.scm.submitDefault({ change: async () => true }, control);
  assert.equal(
    control.inputBox.value,
    "",
    "successful submit clears the SCM draft",
  );
  const detailsPanel = await v.commands.executeCommand(
    "p4Workbench.reviewDetails",
    group,
  );
  assert.ok(
    detailsPanel.webview.html.includes(descriptions.shelf.split("\n")[0]),
  );
  detailsPanel.dispose();
  const roots = await api.workspace.getChildren();
  assert.ok(
    (await api.workspace.getChildren(roots[0])).some(
      (n) => n.label === "View0",
    ),
  );
  assert.ok(
    (
      await api.workspace.getChildren(roots.find((n) => n.kind === "mapped"))
    ).some((n) => n.value === "//depot/sample.txt"),
  );
  const clients = roots.find((n) => n.kind === "clients"),
    branches = roots.find((n) => n.kind === "branches");
  assert.deepEqual(
    (await api.workspace.getChildren(clients)).map((n) => n.value),
    ["workbench-test"],
  );
  assert.deepEqual(
    (await api.workspace.getChildren(branches)).map((n) => n.value),
    ["workbench-mapping"],
  );
  await api.session.state.workspaceState.update("allCatalogOwners", true);
  assert.ok(
    (await api.workspace.getChildren(clients)).some(
      (n) => n.value === "peer-workspace",
    ),
  );
  assert.ok(
    (await api.workspace.getChildren(branches)).some(
      (n) => n.value === "teammate-mapping",
    ),
  );
  await api.session.state.workspaceState.update("allCatalogOwners", false);
  const page = await api.history.provideTimeline(
    file,
    { limit: 1 },
    token.token,
  );
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].description, "rev 2 · teammate · #" + secondCl);
  assert.equal(page.items[0].tooltip.trim(), descriptions.second);
  assert.equal(page.cursor, "1");
  const older = await api.history.provideTimeline(
    file,
    { limit: 1, cursor: page.cursor },
    token.token,
  );
  assert.equal(older.items[0].resourceUri.scheme, "p4-revision");
  assert.equal(
    (await v.workspace.openTextDocument(older.items[0].resourceUri)).getText(),
    "first line\nkeep this line\n",
  );
  const marked = await v.commands.executeCommand("p4Workbench.annotate", file);
  assert.equal(marked.lines, 2);
  assert.equal(
    (await v.workspace.openTextDocument(marked.uri)).getText(),
    "second line\nkeep this line\n",
  );
  const raw = await v.commands.executeCommand(
    "p4Workbench.annotateOutput",
    file,
  );
  assert.equal(raw.scheme, "p4-annotate");
  assert.equal(
    (await v.workspace.openTextDocument(raw)).getText(),
    (
      await api.session.raw(cwd, ["annotate", "-u", "//depot/sample.txt#2"])
    ).trimEnd() + "\n",
  );
  for (const uri of [marked.uri, raw]) {
    const snapshotTimeline = await api.history.provideTimeline(
      uri,
      { limit: 4 },
      token.token,
    );
    assert.deepEqual(
      snapshotTimeline.items.map((r) => r.id),
      ["//depot/sample.txt#2", "//depot/sample.txt#1"],
    );
  }
  const initialEditor = await v.window.showTextDocument(file);
  await initialEditor.edit((e) =>
    e.insert(new v.Position(0, 0), "unsaved local header\n"),
  );
  initialEditor.selection = new v.Selection(2, 0, 2, 0);
  const time = await v.commands.executeCommand("p4Workbench.timeLapse", file);
  assert.equal(time.lines, 2);
  const old = await api.timeLapse.select(1);
  assert.match(
    (await v.workspace.openTextDocument(old.uri)).getText(),
    /^first line/,
  );
  assert.equal(
    v.window.visibleTextEditors.find(
      (e) => e.document.uri.toString() === old.uri.toString(),
    ).selection.active.line,
    1,
  );
  const hover = api.history.provideHover(
    await v.workspace.openTextDocument(old.uri),
    new v.Position(1, 0),
  );
  assert.match(
    hover.contents[0].value.replaceAll("&nbsp;", " "),
    /Document the initial request routes/,
  );
  assert.deepEqual(hover.contents[0].isTrusted.enabledCommands, [
    "p4Workbench.revealOrigin",
    "p4Workbench.origin",
  ]);
  await v.commands.executeCommand("p4Workbench.closeTimeLapse");
  await v.window.showTextDocument(file);
  await v.commands.executeCommand("workbench.action.files.revert");
  const annotation = (
    await api.session.query(cwd, [
      "annotate",
      "-I",
      "-c",
      "-u",
      "//depot/sample.txt#2",
    ])
  ).filter((r) => r.lower);
  assert.deepEqual(
    annotation.map((r) => r.lower),
    [secondCl, firstCl],
  );
  const folderPage = await api.history.folderTimeline(
    [v.Uri.file(cwd)],
    { limit: 1 },
    token.token,
  );
  assert.equal(folderPage.items[0].description, "#" + secondCl + " · teammate");
  const folderNext = await api.history.folderTimeline(
    [v.Uri.file(cwd)],
    { limit: 1, cursor: folderPage.cursor },
    token.token,
  );
  assert.equal(folderNext.items[0].description, "#" + firstCl + " · workbench");
  await v.commands.executeCommand("p4Workbench.workingAnnotation", file);
  const editor = v.window.activeTextEditor;
  assert.equal(editor.document.uri.toString(), file.toString());
  assert.equal(api.history.attribution.get(file.toString())[0], undefined);
  assert.equal(
    api.history.provideHover(
      editor.document,
      new v.Position(editor.document.lineCount - 1, 0),
    ),
    undefined,
  );
  assert.equal(api.history.attribution.get(file.toString())[1].lower, firstCl);
  editor.selection = new v.Selection(0, 0, 0, 0);
  assert.equal(api.history.originItems()[0].label, "Working copy");
  editor.selection = new v.Selection(1, 0, 1, 0);
  const [subject, author, location] = api.history.originItems();
  assert.equal(subject.command.arguments.at(-2), firstCl);
  assert.equal(author.label, "workbench");
  assert.equal(location.label, "Line 2");
  assert.equal(location.description, "Block 1 of 1");
  await v.commands.executeCommand("p4Workbench.p4Annotate", file);
  assert.ok(api.history.focused.has(file.toString()));
  await editor.edit((builder) =>
    builder.insert(new v.Position(0, 0), "unsaved line\n"),
  );
  assert.equal(api.history.attribution.get(file.toString())[2].lower, firstCl);
  await v.commands.executeCommand("workbench.action.files.revert");
  await v.commands.executeCommand("p4Workbench.p4Annotate", file);
  assert.equal(api.history.focused.has(file.toString()), false);
  await v.commands.executeCommand("p4Workbench.diffHave", file);
  assert.ok(
    v.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .some(
        (t) =>
          t.input instanceof v.TabInputTextDiff &&
          t.input.modified.fsPath === file.fsPath,
      ),
  );
  const timeouts = v.Uri.file(path.join(cwd, "timeouts.ts"));
  await v.commands.executeCommand("p4Workbench.workingAnnotation", timeouts);
  const mixed = v.window.activeTextEditor;
  const bulkLines = mixed.document
    .getText()
    .split("\n")
    .flatMap((line, i) => (line.includes("export: 60") ? [i] : []));
  assert.equal(bulkLines.length, 12);
  mixed.selection = new v.Selection(bulkLines[0], 0, bulkLines[0], 0);
  const [, bulkAuthor, bulkLocation] = api.history.originItems();
  assert.equal(bulkAuthor.label, "teammate");
  assert.equal(bulkLocation.description, "Block 1 of 12");
  api.history.nextBlock();
  assert.equal(mixed.selection.active.line, bulkLines[1]);
  mixed.selection = new v.Selection(0, 0, 0, 0);
  assert.equal(api.history.originItems()[1].label, "workbench");
  await v.commands.executeCommand("p4Workbench.workingAnnotation", timeouts);
  const panel = await api.openReview(cwd, cl, "shelved");
  assert.ok(panel.webview.html.includes(descriptions.shelf.split("\n")[0]));
  assert.ok(panel.webview.html.includes(descriptions.shelf.split("\n").at(-1)));
  assert.ok(panel.webview.html.includes("Diff working"));
  assert.ok(panel.webview.html.includes("new.txt"));
  panel.dispose();
  const r = await api.reviewSides(
    cwd,
    cl,
    "shelved",
    { depotFile: "//depot/sample.txt", rev: "2", action: "edit" },
    "workbench-test",
  );
  assert.equal(
    (await v.workspace.openTextDocument(r[0])).getText(),
    "second line\nkeep this line\n",
  );
  assert.equal(
    (await v.workspace.openTextDocument(r[1])).getText(),
    "shelved line\nkeep this line\n",
  );
  const pair = await api.reviewSides(
    cwd,
    cl,
    "shelved",
    { depotFile: "//depot/new.txt", rev: "1", action: "add" },
    "workbench-test",
  );
  assert.equal((await v.workspace.openTextDocument(pair[0])).getText(), "");
  assert.equal(
    (await v.workspace.openTextDocument(pair[1])).getText(),
    "added on shelf\n",
  );
  const working = await api.reviewSides(
    cwd,
    cl,
    "shelved",
    { depotFile: "//depot/sample.txt", rev: "2", action: "edit" },
    "workbench-test",
    true,
  );
  assert.equal(
    (await v.workspace.openTextDocument(working[1])).getText(),
    "working line\nkeep this line\n",
  );
  const folder = await api.folderDiff(
    cwd,
    { kind: "depot", name: "//depot" },
    { kind: "local", name: cwd },
    token.token,
  );
  assert.equal(folder.changes.length, 2);
  assert.equal(folder.skipped, 0);
  await v.commands.executeCommand(
    "vscode.changes",
    "Compare folders",
    folder.changes,
  );
  const local2 = path.join(path.dirname(cwd), "equal");
  fs.mkdirSync(local2);
  for (const name of ["sample.txt", "new.txt", "timeouts.ts"])
    fs.copyFileSync(path.join(cwd, name), path.join(local2, name));
  assert.equal(
    (
      await api.folderDiff(
        cwd,
        { kind: "local", name: local2 },
        { kind: "local", name: cwd },
        token.token,
      )
    ).changes.length,
    0,
  );
  await api.scm.refresh();
  assert.equal(api.scm.control.count, 2);
  const name = "space # %.txt";
  const special = path.join(cwd, name);
  fs.writeFileSync(special, "literal\n");
  await v.commands.executeCommand("p4Workbench.add", v.Uri.file(special));
  assert.ok(
    (await api.session.query(cwd, ["opened"])).some((r) =>
      r.depotFile.includes("space %23 %25.txt"),
    ),
  );
  await api.scm.refresh();
  assert.equal(control.inputBox.visible, true);
  assert.equal(api.scm.provideFileDecoration(v.Uri.file(special)).badge, "A");
  assert.equal(await api.fileSync.update(v.Uri.file(special)), "Pending add");
  const streams = await api.workspace.getChildren(
    roots.find((n) => n.kind === "streams"),
  );
  assert.ok(streams.some((n) => n.value === "//product/dev"));
  const fields = await api.workspace.getChildren(
    streams.find((n) => n.value === "//product/dev"),
  );
  assert.ok(
    fields.some((n) => n.label === "Parent" && n.value === "//product/main"),
  );
  const extra = path.join(cwd, "offline.txt");
  fs.writeFileSync(extra, "offline edit\n");
  const preview = await api.session.query(cwd, ["reconcile", "-n", extra]);
  assert.ok(preview.some((r) => r.action === "add"));
  await api.actions.perform(cwd, ["reconcile", extra], "Reconcile test file");
  const form = await api.actions.perform(
    cwd,
    ["change", "-i"],
    "Create test change",
    newChangeSpec(descriptions.offline),
  );
  const newId = form.match(/Change (\d+)/)[1];
  await api.actions.perform(
    cwd,
    ["reopen", "-c", newId, extra],
    "Move into test change",
  );
  await api.session.raw(cwd, ["shelve", "-c", newId]);
  await api.session.raw(cwd, ["reopen", "-c", "default", extra]);
  await api.scm.refresh();
  const shelfOnly = api.scm.groups.get(newId);
  assert.equal(shelfOnly.contextValue, "p4OwnedShelf");
  assert.deepEqual(
    shelfOnly.resourceStates.map((r) => r.contextValue),
    ["p4Shelved"],
  );
  assert.ok(
    def.resourceStates.some(
      (r) => r.contextValue === "p4Opened" && r.resourceUri.fsPath === extra,
    ),
  );
  const shelfDetails = await v.commands.executeCommand(
    "p4Workbench.reviewDetails",
    shelfOnly,
  );
  assert.ok(shelfDetails.webview.html.includes("offline.txt"));
  assert.ok(shelfDetails.webview.html.includes("Diff working"));
  shelfDetails.dispose();
  await api.session.raw(cwd, ["shelve", "-d", "-c", newId]);
  await api.scm.refresh();
  assert.equal(api.scm.groups.get(newId).resourceStates.length, 0);
  assert.equal(api.scm.groups.get(newId).contextValue, undefined);
  await api.session.raw(cwd, ["delete", "-c", newId, timeouts.fsPath]);
  await api.session.raw(cwd, ["shelve", "-c", newId, timeouts.fsPath]);
  await api.session.raw(cwd, ["revert", "-c", newId, timeouts.fsPath]);
  await api.scm.refresh();
  const [deletedShelf] = api.scm.groups.get(newId).resourceStates;
  assert.equal(deletedShelf.contextValue, "p4Shelved");
  await v.commands.executeCommand(
    deletedShelf.command.command,
    ...deletedShelf.command.arguments,
  );
  const deletionTab = v.window.tabGroups.activeTabGroup.activeTab;
  assert.equal(
    deletionTab.input.modified.toString(),
    deletedShelf.resourceUri.toString(),
  );
  assert.equal(
    (await v.workspace.openTextDocument(deletionTab.input.modified)).getText(),
    "",
  );
  await v.window.tabGroups.close(deletionTab);
  await api.session.raw(cwd, ["shelve", "-d", "-c", newId]);
  await api.session.raw(cwd, ["reopen", "-c", newId, extra]);
  await api.actions.perform(cwd, ["submit", "-c", newId], "Submit test change");
  const [submitted] = await api.session.query(cwd, ["describe", "-s", newId]);
  assert.equal(submitted.status, "submitted");
  assertTestChange(submitted);
  assert.equal(submitted.desc.trim(), descriptions.offline);
  assert.equal(submitted.depotFile0, "//depot/offline.txt");
  await api.actions.perform(
    cwd,
    ["sync", extra + "#none"],
    "Remove synced test revision",
  );
  const mapped = await api.workspace.getChildren(
    roots.find((n) => n.kind === "mapped"),
  );
  assert.ok(
    mapped.some(
      (n) =>
        n.value === "//depot/offline.txt" &&
        String(n.description).includes("Not synced"),
    ),
  );
  await v.commands.executeCommand("p4Workbench.map");
  for (
    let i = 0;
    i < 40 &&
    !v.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .some((t) => t.label === "Stream map");
    i++
  )
    await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(
    v.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .some((t) => t.label === "Stream map"),
  );
  await require("./changeEditor.cjs").testChangeEditor(api, cwd);
  await require("./annotation.cjs").testAnnotation(api, cwd);
  await require("./workspaceHub.cjs").testWorkspaceHub(api, cwd);
  await require("./branchSpec.cjs").testBranchSpec(api, cwd);
  await require("./branchFlow.cjs").testBranchFlow(api, cwd);
  await require("./reviewContext.cjs").checkReviewContext(api, cwd);
  await require("./integrations.cjs").checkIntegrations(api, file);
  await require("./stageIntegration.cjs").testStageIntegration(api, cwd);
  await require("./lineContext.cjs").testLineContext(api, cwd);
  await require("./shelfReview.cjs").checkShelfReview(api, file);
  await require("./pendingDiffBatch.cjs").checkPendingDiffBatch(api, file);
  await require("./scmRefresh.cjs").checkScmRefresh(api, cwd);
  await require("./shelfDescriptionRace.cjs").testShelfDescriptionRace(api, cwd);
  await require("./moveFiles.cjs").testMoveFiles(api, cwd);
  await require("./selectiveUnshelve.cjs").testSelectiveUnshelve(api, cwd);
  await require("./revisionReads.cjs").checkRevisionReads(api, file);
  await require("./fileHistoryWorking.cjs").checkFileHistoryWorking(api, file);
  await require("./workflowSettings.cjs").checkWorkflowSettings(
    api,
    file,
    firstCl,
  );
  await require("./changelistActions.cjs").testChangelistActions(api, cwd);
  await require("./fileAutomation.cjs").testFileAutomation(api, cwd);
  await require("./annotateOrigin.cjs").checkAnnotateOrigin(api, file);
  await require("./workspaceReconcile.cjs").testWorkspaceReconcile(api, cwd);
  await require("./clRevert.cjs").testCLRevert(api, cwd);
  token.dispose();
  console.log("P4 Workbench extension host checks passed.");
};
