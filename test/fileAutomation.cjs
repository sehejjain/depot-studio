const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v = require("vscode");
const { descriptions } = require("./changes.cjs");

exports.testFileAutomation = async function (api, cwd) {
  const s = api.session;
  const dir = path.join(cwd, "file-automation-test");
  const depot = "//depot/file-automation-test/";
  const uri = (name) => v.Uri.file(path.join(dir, name));
  const options = ["autoEditOnSave", "autoAddOnCreate", "autoDeleteOnRemove"];
  const config = v.workspace.getConfiguration("p4Workbench", uri("saved.txt"));
  const target = v.ConfigurationTarget.Workspace;
  const oldSettings = options.map((key) => config.inspect(key).workspaceValue);
  const oldClient = await s.raw(cwd, ["client", "-o"]);
  const currentQuery = s.query;
  const second = v.workspace.workspaceFolders?.find(
    (folder) =>
      folder.uri.fsPath !==
      v.workspace.getWorkspaceFolder(uri("saved.txt")).uri.fsPath,
  );
  const opened = async () => {
    const rows = await s.query(cwd, ["opened", "-a", depot + "..."]);
    return new Map(
      rows
        .filter((r) => r.depotFile)
        .map((r) => [r.depotFile.slice(depot.length), r]),
    );
  };
  async function workspaceEdit(change) {
    const edit = new v.WorkspaceEdit();
    change(edit);
    assert.ok(await v.workspace.applyEdit(edit));
    await api.fileAutomation.idle();
  }
  const create = (name) =>
    workspaceEdit((edit) =>
      edit.createFile(uri(name), {
        contents: Buffer.from("created " + name + "\n"),
      }),
    );
  const remove = (name, options) =>
    workspaceEdit((edit) => edit.deleteFile(uri(name), options));
  async function save(name, prefix) {
    const doc = await v.workspace.openTextDocument(uri(name));
    const edit = new v.WorkspaceEdit();
    edit.insert(doc.uri, new v.Position(0, 0), prefix);
    assert.ok(await v.workspace.applyEdit(edit));
    assert.ok(await doc.save(), "VS Code saved the edited document: " + name);
    await api.fileAutomation.idle();
    assert.equal(fs.readFileSync(doc.uri.fsPath, "utf8"), doc.getText());
  }
  const seeded = [
    "saved.txt",
    "retry.txt",
    "remove.txt",
    "opened.txt",
    "disabled.txt",
    "folder/child.txt",
  ];
  fs.mkdirSync(path.join(dir, "folder"), { recursive: true });
  for (const name of seeded) fs.writeFileSync(uri(name).fsPath, name + "\n");
  await s.raw(cwd, ["add", ...seeded.map((name) => uri(name).fsPath)]);
  await s.raw(cwd, ["submit", "-d", descriptions.first, depot + "..."]);
  let folderSetting;
  try {
    for (const option of options) {
      assert.equal(config.inspect(option).defaultValue, false);
      assert.equal(config.get(option), false);
    }
    await create("disabled-create.txt");
    await remove("disabled.txt");
    assert.equal((await opened()).size, 0);

    await config.update("autoEditOnSave", true, target);
    const edits = [];
    let rejectOnce = true;
    s.query = function (dir, args, ...rest) {
      if (args[0] === "edit" && args[1]?.startsWith(depot)) {
        edits.push(args[1]);
        if (args[1] === depot + "retry.txt" && rejectOnce) {
          rejectOnce = false;
          return Promise.reject(new Error("Simulated checkout failure"));
        }
      }
      return currentQuery.call(this, dir, args, ...rest);
    };
    assert.equal(
      fs.statSync(uri("saved.txt").fsPath).mode & 0o222,
      0,
      "A submitted file starts read-only",
    );
    await save("saved.txt", "first edit\n");
    await save("saved.txt", "second edit\n");
    assert.equal((await opened()).get("saved.txt")?.action, "edit");
    assert.equal(
      edits.filter((name) => name === depot + "saved.txt").length,
      1,
    );
    assert.equal(
      fs.readFileSync(uri("saved.txt").fsPath, "utf8"),
      "second edit\nfirst edit\nsaved.txt\n",
    );

    // A writable workspace can still save when checkout temporarily fails.
    fs.chmodSync(uri("retry.txt").fsPath, 0o644);
    await save("retry.txt", "saved during outage\n");
    assert.ok(!(await opened()).has("retry.txt"));
    await save("retry.txt", "retried\n");
    assert.equal((await opened()).get("retry.txt")?.action, "edit");
    assert.equal(
      edits.filter((name) => name === depot + "retry.txt").length,
      2,
    );
    assert.equal(
      fs.readFileSync(uri("retry.txt").fsPath, "utf8"),
      "retried\nsaved during outage\nretry.txt\n",
    );

    await config.update("autoAddOnCreate", true, target);
    await create("new-file.txt");
    assert.equal((await opened()).get("new-file.txt")?.action, "add");
    assert.equal(
      fs.readFileSync(uri("new-file.txt").fsPath, "utf8"),
      "created new-file.txt\n",
    );
    fs.writeFileSync(
      path.join(dir, process.env.P4CONFIG),
      "P4IGNORE=.automation-ignore\n",
    );
    fs.writeFileSync(path.join(dir, ".automation-ignore"), "ignored.txt\n");
    await create("ignored.txt");
    fs.mkdirSync(path.join(dir, "other-client"));
    fs.writeFileSync(
      path.join(dir, "other-client", process.env.P4CONFIG),
      "P4CLIENT=peer-workspace\n",
    );
    await create("other-client/foreign.txt");
    fs.mkdirSync(path.join(dir, "excluded"));
    const view = "//depot/... //workbench-test/...";
    assert.ok(oldClient.includes(view));
    await s.raw(cwd, ["client", "-i"], {
      input: oldClient.replace(
        view,
        view +
          "\n\t-" +
          depot +
          "excluded/... //workbench-test/file-automation-test/excluded/...",
      ),
    });
    await create("excluded/unmapped.txt");
    const allClients = await s.query(cwd, ["opened", "-a"]);
    assert.ok(
      !allClients.some((row) =>
        /(?:ignored|foreign|unmapped)\.txt$/.test(row.depotFile || ""),
      ),
    );

    if (second) {
      const otherConfig = v.workspace.getConfiguration(
        "p4Workbench",
        second.uri,
      );
      folderSetting =
        otherConfig.inspect("autoAddOnCreate").workspaceFolderValue;
      await otherConfig.update(
        "autoAddOnCreate",
        false,
        v.ConfigurationTarget.WorkspaceFolder,
      );
      assert.equal(
        v.workspace
          .getConfiguration("p4Workbench", second.uri)
          .get("autoAddOnCreate"),
        false,
      );
      assert.equal(
        v.workspace
          .getConfiguration("p4Workbench", uri("new-file.txt"))
          .get("autoAddOnCreate"),
        true,
      );
      const secondFile = v.Uri.joinPath(
        second.uri,
        "file-automation-other-root.txt",
      );
      await workspaceEdit((edit) =>
        edit.createFile(secondFile, { contents: Buffer.from("second root\n") }),
      );
      assert.equal(fs.readFileSync(secondFile.fsPath, "utf8"), "second root\n");
      assert.ok(
        !(await s.query(cwd, ["opened", "-a"])).some((row) =>
          row.depotFile?.endsWith("/file-automation-other-root.txt"),
        ),
      );
    }

    await config.update("autoDeleteOnRemove", true, target);
    await s.raw(cwd, ["edit", uri("opened.txt").fsPath]);
    await remove("remove.txt");
    await remove("opened.txt");
    await remove("folder", { recursive: true });
    await workspaceEdit((edit) =>
      edit.renameFile(uri("disabled-create.txt"), uri("renamed.txt")),
    );
    const final = await opened();
    assert.equal(final.get("remove.txt")?.action, "delete");
    assert.equal(
      final.get("opened.txt")?.action,
      "edit",
      "Preserve the existing open action",
    );
    assert.ok(
      !final.has("folder/child.txt"),
      "A folder removal does not recurse into P4",
    );
    assert.ok(!final.has("renamed.txt"));
    assert.equal(
      fs.readFileSync(uri("renamed.txt").fsPath, "utf8"),
      "created disabled-create.txt\n",
    );
  } finally {
    s.query = currentQuery;
    if (second)
      await v.workspace
        .getConfiguration("p4Workbench", second.uri)
        .update(
          "autoAddOnCreate",
          folderSetting,
          v.ConfigurationTarget.WorkspaceFolder,
        );
    for (const [index, option] of options.entries())
      await config.update(option, oldSettings[index], target);
    await s.raw(cwd, ["client", "-i"], { input: oldClient });
    await s.raw(cwd, ["revert", depot + "..."]);
  }
};
