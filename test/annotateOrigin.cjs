const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions } = require("./changes.cjs");

async function integratedFile(session, cwd) {
  const source = "//depot/annotate-origin-source.txt";
  const target = "//depot/annotate-origin-target.txt";
  const local = (depot) => path.join(cwd, path.posix.basename(depot));
  const lines = [
    "one",
    "spacer",
    "three",
    "more",
    ...Array.from({ length: 90 }, (_, i) => "unchanged line " + i),
  ];
  const write = (depot, first, third) => {
    const contents = [...lines];
    contents[0] = first;
    contents[2] = third;
    fs.writeFileSync(local(depot), contents.join("\n") + "\n");
  };
  const run = (args) => session.raw(cwd, args);
  const submit = async (user, depot, description) => {
    await run(["-u", user, "submit", "-d", description, depot]);
    const [record] = await session.query(cwd, ["files", depot + "#head"]);
    return record.change;
  };
  write(source, "one", "three");
  await run(["add", source]);
  const first = await submit("workbench", source, descriptions.first);
  await run(["-u", "teammate", "copy", source, target]);
  await submit("teammate", target, descriptions.second);
  await run(["-u", "teammate", "edit", target]);
  write(target, "one", "target three");
  const targetEdit = await submit("teammate", target, descriptions.alternate);
  await run(["edit", source]);
  write(source, "source one", "three");
  const sourceEdit = await submit("workbench", source, descriptions.offline);
  await run(["-u", "teammate", "integrate", source, target]);
  await run(["-u", "teammate", "resolve", "-am", target]);
  await submit("teammate", target, descriptions.draft);
  return {
    uri: v.Uri.file(local(target)),
    source,
    target,
    first,
    sourceEdit,
    targetEdit,
  };
}

exports.checkAnnotateOrigin = async function (api, file) {
  const cwd = path.dirname(file.fsPath);
  const { session, history } = api;
  const { uri, source, target, first, sourceEdit, targetEdit } =
    await integratedFile(session, cwd);
  const origin = (uri, lineNumber) => history.originTarget({ uri, lineNumber });
  const hover = async (doc, lineNumber) =>
    (await history.provideHover(doc, new v.Position(lineNumber - 1, 0)))
      ?.contents[0];
  async function check(doc, lineNumber, change, author, revision) {
    const card = await hover(doc, lineNumber);
    assert.ok(
      card?.value,
      "Origin hover on " + doc.uri + " line " + lineNumber,
    );
    const text = card.value.replaceAll("\\", "").replaceAll("&nbsp;", " ");
    assert.ok(text.includes(author), text);
    assert.ok(text.includes(revision), text);
    assert.deepEqual(
      new Set(card.isTrusted.enabledCommands),
      new Set(["p4Workbench.origin", "p4Workbench.revealOrigin"]),
    );
    const link = card.value.match(
      /\(command:p4Workbench\.revealOrigin\?([^)]*)\)/,
    );
    assert.ok(link, card.value);
    const [arg] = JSON.parse(decodeURIComponent(link[1]));
    assert.ok(Number.isSafeInteger(arg.annotation));
    assert.deepEqual(arg, {
      annotation: arg.annotation,
      uri: doc.uri.toString(),
      lineNumber,
      version: doc.version,
      change,
    });
    const located = await history.originTarget(arg);
    assert.equal(located?.cwd, cwd);
    assert.equal(located?.change, change);
    return arg;
  }

  const initialQuery = session.query;
  let reads = 0;
  session.query = function (dir, args, options) {
    const input = args.join("\n") + "\n" + (options?.input ?? "");
    if (input.includes(source) || input.includes(target)) reads++;
    return initialQuery.call(this, dir, args, options);
  };
  let dirtyDocument;
  try {
    await history.annotateMode(uri, false);
    const doc = await v.workspace.openTextDocument(uri);
    const marks = [];
    const pane = {
      document: doc,
      selection: new v.Selection(6, 0, 6, 0),
      visibleRanges: [new v.Range(4, 0, 8, 0)],
      setDecorations(_kind, entries) {
        marks.push(entries);
      },
    };
    history.paintVisibleOrigins(pane);
    assert.match(
      marks.at(-1).find((m) => m.range.start.line === 6).renderOptions.before
        .contentText,
      new RegExp("#" + first),
    );
    const pinned = await check(doc, 1, sourceEdit, "workbench", source + "#2");
    await check(doc, 2, first, "workbench", source + "#1");
    await check(doc, 3, targetEdit, "teammate", target + "#2");
    assert.equal(
      await origin(uri, doc.lineCount),
      undefined,
      "Trailing newline has no submitted line",
    );
    for (let line = 5; line < doc.lineCount; line++)
      assert.ok((await hover(doc, line))?.value);
    assert.ok(
      reads < 24,
      reads + " P4 reads for 94 lines sharing three origins",
    );

    await history.annotateMode(uri, true);
    marks.length = 0;
    history.selection(pane);
    assert.equal(marks[0].length, 1);
    assert.equal(marks[0][0].range.start.line, 6);
    assert.match(
      marks[0][0].renderOptions.before.contentText,
      new RegExp("#" + first),
    );
    await check(doc, 1, sourceEdit, "workbench", source + "#2");
    await v.window.showTextDocument(file, { preview: false });
    assert.equal(
      (await origin(uri, 3))?.change,
      targetEdit,
      "Gutter resolves the requested inactive editor",
    );
    assert.equal((await history.originTarget(pinned))?.change, sourceEdit);

    const snapshot = (await history.showAnnotated(cwd, target, "3")).uri;
    const submitted = await v.workspace.openTextDocument(snapshot);
    await check(submitted, 1, sourceEdit, "workbench", source + "#2");
    await history.annotateMode(snapshot, true);
    await check(submitted, 3, targetEdit, "teammate", target + "#2");

    history.hideAnnotations(snapshot);
    assert.equal(await origin(snapshot, 3), undefined);
    const previousQuery = session.query;
    session.query = async function (dir, args, opts) {
      const rows = await previousQuery.call(this, dir, args, opts);
      return args[0] === "info"
        ? rows.map((row) => ({ ...row, serverRoot: row.serverRoot + "-other" }))
        : rows;
    };
    try {
      assert.equal(
        await history.originTarget(pinned),
        undefined,
        "Changed server at same cwd invalidates the hover action",
      );
    } finally {
      session.query = previousQuery;
    }
    await session.raw(cwd, ["edit", target]);
    dirtyDocument = doc;
    await v.window.showTextDocument(doc, { preview: false });
    const edit = new v.WorkspaceEdit();
    edit.insert(uri, new v.Position(0, 0), "unsubmitted\n");
    assert.ok(await v.workspace.applyEdit(edit));
    history.paint(v.window.activeTextEditor);
    assert.equal(
      await history.originTarget(pinned),
      undefined,
      "Hover arguments are stale after a buffer edit",
    );
    assert.equal(
      await origin(uri, 1),
      undefined,
      "A local line has no changelist",
    );
    assert.equal(
      (await origin(uri, 2))?.change,
      sourceEdit,
      "Submitted line follows the buffer edit",
    );
    const local = await hover(doc, 1);
    assert.ok(!local?.isTrusted, "A local line has no changelist command link");
  } finally {
    history.hideAnnotations(uri);
    session.query = initialQuery;
    if (dirtyDocument) {
      await v.window.showTextDocument(dirtyDocument);
      if (dirtyDocument.isDirty)
        await v.commands.executeCommand("workbench.action.files.revert");
      await session.raw(cwd, ["revert", target]);
    }
  }
};
