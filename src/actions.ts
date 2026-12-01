import * as v from "vscode";
import * as path from "node:path";
import { Session, firstLine } from "./session";
import { syncSummary, syncTarget } from "./fileStatus";
import { localSpec, changeForm } from "./p4";
import type { Item } from "./views";

export async function confirm(label: string, detail: string) {
  return (
    (await v.window.showWarningMessage(
      label,
      { modal: true, detail },
      "Continue",
    )) === "Continue"
  );
}
export class Actions {
  private forms = new Map<
    string,
    { cwd: string; type: string; identity: string; original: string }
  >();
  constructor(private s: Session) {}
  async perform(cwd: string, args: string[], title: string, input?: string) {
    const text = await v.window.withProgress(
      { location: v.ProgressLocation.Notification, title, cancellable: false },
      () => this.s.raw(cwd, args, { input, timeout: 15 * 60 * 1000 }),
    );
    this.s.output.appendLine(text.trim());
    this.s.changed.fire();
    void v.window.setStatusBarMessage(
      "$(check) " + (firstLine(text) || title).slice(0, 120),
      5000,
    );
    return text;
  }
  async pickChange(cwd: string, includeDefault = false) {
    const [info] = await this.s.query(cwd, ["info"]);
    const rows = await this.s.query(cwd, [
      "changes",
      "-s",
      "pending",
      "-u",
      info.userName,
      "-c",
      info.clientName,
    ]);
    const choices = rows.map((r) => ({
      label: "#" + r.change,
      description: firstLine(r.desc),
      id: r.change,
    }));
    if (includeDefault)
      choices.unshift({
        label: "Default changelist",
        description: "",
        id: "default",
      });
    return (
      await v.window.showQuickPick(choices, {
        title: "Select a pending changelist",
        matchOnDescription: true,
      })
    )?.id;
  }
  async file(action: string, arg?: v.Uri | Item) {
    const uri = await this.s.currentFile(
      arg instanceof v.Uri ? arg : undefined,
    );
    const cwd = await this.s.directoryFor(uri);
    const file = localSpec(uri.fsPath);
    const doc = v.workspace.textDocuments.find(
      (d) => d.uri.toString() === uri.toString(),
    );
    if (
      doc?.isDirty &&
      [
        "delete",
        "revert",
        "sync",
        "rename",
        "syncRevision",
        "resolveFile",
      ].includes(action)
    )
      throw new Error(
        "Save or discard the unsaved editor changes before updating this file on disk.",
      );
    if (action === "fileInfo") {
      const [result, opened] = await Promise.all([
        this.s.raw(cwd, ["fstat", "-Ol", file]),
        this.s.query(cwd, ["opened", "-a", file]),
      ]);
      const content =
        result +
        "\n" +
        opened
          .filter((r) => r.user)
          .map(
            (r) =>
              r.user +
              "@" +
              r.client +
              " · " +
              r.action +
              (r.locked !== undefined ? " · locked" : ""),
          )
          .join("\n");
      await v.window.showTextDocument(
        await v.workspace.openTextDocument({ content, language: "plaintext" }),
      );
      return;
    }
    let args: string[] = [action, file];
    if (action === "add")
      args = /[%@#*]/.test(uri.fsPath)
        ? ["add", "-f", uri.fsPath]
        : ["add", file];
    if (action === "reopen") {
      const cl = await this.pickChange(cwd, true);
      if (!cl) return;
      args = ["reopen", "-c", cl, file];
    }
    if (action === "rename") {
      const target = await v.window.showInputBox({
        title: "Move opened file",
        value: path.basename(uri.fsPath),
        validateInput: (t) =>
          !t || /[\/\\]/.test(t) || [".", ".."].includes(t)
            ? "Enter a file name in the same directory."
            : undefined,
      });
      if (!target || target === path.basename(uri.fsPath)) return;
      args = [
        "move",
        file,
        localSpec(path.join(path.dirname(uri.fsPath), target)),
      ];
    }
    if (action === "syncRevision") {
      const id = await v.window.showInputBox({
        title: "Sync file to revision",
        prompt: "Revision number",
        validateInput: (t) =>
          /^[1-9]\d*$/.test(t)
            ? undefined
            : "Enter a positive revision number.",
      });
      if (!id) return;
      args = ["sync", file + "#" + id];
    }
    if (
      ["delete", "revert", "syncRevision"].includes(action) &&
      !(await confirm(
        action === "revert"
          ? "Discard local changes to this file?"
          : action === "delete"
            ? "Open this file for deletion?"
            : "Replace the working file with this revision?",
        uri.fsPath,
      ))
    )
      return;
    await this.perform(cwd, args, "Perforce · " + action);
  }
  async change(action: string, id?: string, message?: string) {
    const cwd = await this.s.directory();
    if (!cwd) return;
    if (action === "newChange") {
      const desc = await v.window.showInputBox({
        title: "Create an empty changelist",
        prompt: "Description",
        validateInput: (t) => (t.trim() ? undefined : "Enter a description."),
      });
      if (!desc) return;
      const template = await this.s.raw(cwd, ["change", "-o"]);
      await this.perform(
        cwd,
        ["change", "-i"],
        "Create changelist",
        changeForm(template, desc, true),
      );
      return;
    }
    if (!id && action === "unshelve") {
      const rows = await this.s.query(cwd, [
        "changes",
        "-s",
        "shelved",
        "-m",
        "200",
      ]);
      id = (
        await v.window.showQuickPick(
          rows.map((r) => ({
            label: "#" + r.change,
            description: r.user + " · " + firstLine(r.desc),
            id: r.change,
          })),
          { title: "Choose a shelf to unshelve", matchOnDescription: true },
        )
      )?.id;
    } else if (!id) id = await this.pickChange(cwd, action === "submit");
    if (!id) return;
    if (id !== "default" && !/^[1-9]\d*$/.test(id))
      throw new Error("Select a numbered changelist.");
    if (action === "editChange") {
      await this.spec("change", id, cwd);
      return;
    }
    if (action === "unshelve") {
      const dest = await this.pickChange(cwd, true);
      if (!dest) return;
      const preview = await this.s.raw(cwd, [
        "unshelve",
        "-n",
        "-s",
        id,
        "-c",
        dest,
      ]);
      if (
        await confirm(
          "Unshelve #" +
            id +
            " into " +
            (dest === "default" ? "default" : "#" + dest) +
            "?",
          preview,
        )
      )
        await this.perform(
          cwd,
          ["unshelve", "-s", id, "-c", dest],
          "Unshelve changelist",
        );
      return;
    }
    const actions: Record<string, string[]> = {
      shelve: ["shelve", "-c", id],
      replaceShelf: ["shelve", "-r", "-c", id],
      deleteShelf: ["shelve", "-d", "-c", id],
      deleteChange: ["change", "-d", id],
      submit: ["submit", "-c", id],
    };
    if (!actions[action]) throw new Error("Unknown changelist action.");
    if (action === "submit" && id === "default") {
      const description =
        message ??
        (await v.window.showInputBox({
          title: "Submit the default changelist",
          prompt: "Submit description",
        }));
      if (!description?.trim()) return;
      actions.submit = ["submit", "-d", description];
    }
    const label: Record<string, string> = {
      submit: "Submit",
      shelve: "Shelve",
      replaceShelf: "Replace shelved files in",
      deleteShelf: "Delete the shelf in",
      deleteChange: "Delete empty",
    };
    const change = id === "default" ? "default changelist" : "#" + id;
    const detail =
      action === "submit"
        ? (await this.s.query(cwd, ["opened", "-c", id]))
            .filter((r) => r.depotFile)
            .map((r) => r.action + "  " + r.depotFile)
            .join("\n")
        : change;
    if (
      !(await confirm(
        label[action] + " " + change + "?",
        detail || "No opened files.",
      ))
    )
      return;
    await this.perform(cwd, actions[action], label[action] + " " + change);
    return true;
  }
  async preview(operation: "reconcile" | "resolve" | "sync", uri?: v.Uri) {
    const cwd =
      uri?.scheme === "file"
        ? await this.s.directoryFor(uri)
        : await this.s.directory();
    if (!cwd) return;
    const fileTarget = uri?.scheme === "file" && uri.fsPath !== cwd;
    const scope = fileTarget
      ? localSpec(uri.fsPath)
      : operation === "sync" && uri?.scheme !== "file"
        ? "//" + this.s.info.clientName + "/..."
        : localSpec(cwd) + path.sep + "...";
    const output = await this.s.query(cwd, [
      operation,
      "-n",
      ...(operation === "sync" ? ["-m", "501"] : []),
      scope,
    ]);
    const candidates = output.filter(
      (r) =>
        r.depotFile ||
        r.clientFile ||
        r.fromFile ||
        (operation !== "sync" && r.data),
    );
    const limited = operation === "sync" && candidates.length > 500;
    const rows = limited ? candidates.slice(0, 500) : candidates;
    if (!rows.length) {
      void v.window.showInformationMessage(
        operation === "sync"
          ? "P4 reports no incoming revisions for this scope."
          : "No files to " + operation + ".",
      );
      return;
    }
    const choices = rows.map((r) => ({
      label:
        operation === "sync"
          ? path.posix.basename(r.depotFile || r.clientFile)
          : r.depotFile || r.clientFile || r.fromFile || r.data,
      description: [r.action || r.resolveType, r.rev ? "#" + r.rev : ""]
        .filter(Boolean)
        .join(" · "),
      detail: operation === "sync" ? r.depotFile : undefined,
      picked: true,
      localPath: r.clientFile,
      spec:
        operation === "sync"
          ? syncTarget(r)
          : r.depotFile ||
            (r.clientFile && !r.clientFile.startsWith("//")
              ? localSpec(r.clientFile)
              : r.clientFile),
    }));
    const selected = await v.window.showQuickPick(choices, {
      canPickMany: true,
      title:
        operation === "sync"
          ? "Incoming revisions · " + syncSummary(rows, limited)
          : "Preview " + operation + " · select files to apply",
      placeHolder:
        operation === "sync"
          ? "Select files to sync to the listed revisions"
          : undefined,
      matchOnDetail: true,
      matchOnDescription: true,
    });
    if (!selected?.length) return;
    const specs = [...new Set(selected.map((x) => x.spec))];
    if (specs.some((s) => !s))
      throw new Error("The preview did not return a file path.");
    if (specs.length > 500)
      throw new Error("Choose up to 500 files per operation.");
    const flag =
      operation === "resolve"
        ? (
            await v.window.showQuickPick(
              [
                {
                  label: "Safe resolve",
                  description: "Accept only unambiguous versions",
                  flag: "-as",
                },
                {
                  label: "Automatic merge",
                  description: "Merge non-conflicting edits",
                  flag: "-am",
                },
              ],
              { title: "Resolve method" },
            )
          )?.flag
        : undefined;
    if (operation === "resolve" && !flag) return;
    if (
      !(await confirm(
        "Apply " +
          operation +
          " to " +
          specs.length +
          (specs.length === 1 ? " file?" : " files?"),
        specs.slice(0, 20).join("\n"),
      ))
    )
      return;
    if (operation !== "reconcile") {
      const paths = new Set(
        selected.map((row) =>
          row.localPath &&
          path.isAbsolute(row.localPath) &&
          !row.localPath.startsWith("//")
            ? v.Uri.file(row.localPath).toString()
            : undefined,
        ),
      );
      const dirty = v.workspace.textDocuments.find(
        (doc) =>
          doc.isDirty &&
          doc.uri.scheme === "file" &&
          (paths.has(doc.uri.toString()) || paths.has(undefined)),
      );
      if (dirty)
        throw new Error(
          "Save or discard unsaved changes before updating " +
            path.basename(dirty.uri.fsPath) +
            ".",
        );
    }
    await this.perform(
      cwd,
      [operation, ...(flag ? [flag] : []), ...specs],
      "Perforce · " + operation,
    );
  }
  async spec(type: string, id: string, cwd: string) {
    if (
      !["client", "branch", "stream", "label", "job", "change"].includes(
        type,
      ) ||
      !id ||
      id.startsWith("-")
    )
      throw new Error("Invalid specification.");
    const text = await this.s.raw(cwd, [type, "-o", id]);
    const doc = await v.workspace.openTextDocument({
      content: text,
      language: "plaintext",
    });
    this.forms.set(doc.uri.toString(), {
      cwd,
      type,
      identity: id,
      original: text,
    });
    await v.window.showTextDocument(doc);
    void v.window.showInformationMessage(
      "Edit this form, then run “Depot Studio: Apply Edited Specification”.",
    );
  }
  forget(doc: v.TextDocument) {
    this.forms.delete(doc.uri.toString());
  }
  isForm(doc?: v.TextDocument) {
    return !!doc && this.forms.has(doc.uri.toString());
  }
  async applySpec() {
    const doc = v.window.activeTextEditor?.document;
    const form = doc && this.forms.get(doc.uri.toString());
    if (!doc || !form)
      throw new Error("Open a Perforce specification from Depot Studio first.");
    const key = form.type[0].toUpperCase() + form.type.slice(1);
    const field = new RegExp("^" + key + ":\\s*(.+)$", "m");
    if (doc.getText().match(field)?.[1]?.trim() !== form.identity)
      throw new Error("Keep the identity of this specification unchanged.");
    const comparable = (text: string) => text.replace(/^Access:.*$/gm, "");
    if (
      comparable(
        await this.s.raw(form.cwd, [form.type, "-o", form.identity]),
      ) !== comparable(form.original)
    )
      throw new Error(
        "The server specification changed. Reopen it before applying edits.",
      );
    if (
      await confirm(
        "Apply changes to " + form.type + " " + form.identity + "?",
        "This updates the specification on the Perforce server.",
      )
    ) {
      await this.perform(
        form.cwd,
        [form.type, "-i"],
        "Update specification",
        doc.getText(),
      );
      this.forms.delete(doc.uri.toString());
      await v.commands.executeCommand(
        "setContext",
        "depotStudio.editingSpec",
        false,
      );
    }
  }
}
