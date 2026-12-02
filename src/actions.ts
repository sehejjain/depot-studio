import * as v from "vscode";
import * as path from "node:path";
import { Session, firstLine } from "./session";
import { syncSummary, syncTarget } from "./fileStatus";
import { localSpec } from "./p4";
import { ChangeEditor } from "./changeEditor";
import { openShelfReview } from "./shelfReview";
import { unshelveSelected } from "./unshelve";
import type { Item } from "./views";

export async function confirm(
  label: string,
  detail: string,
  action = "Continue",
) {
  return (
    (await v.window.showWarningMessage(
      label,
      { modal: true, detail },
      action,
    )) === action
  );
}
function branchNameIssue(value: string) {
  if (
    !value ||
    value.startsWith("-") ||
    /[\s\u0000-\u001f\u007f@#*,]/u.test(value) ||
    value.includes("...")
  )
    return "Enter a branch mapping name without whitespace, wildcards, revision characters, commas, or a leading dash.";
}

export class Actions {
  private forms = new Map<
    string,
    { cwd: string; type: string; identity: string; original?: string }
  >();
  private applying = new Set<string>();
  confirmShelfReplacement(id: string, detail: string) {
    return confirm(
      "Replace shelved files in #" + id + "?",
      detail,
      "Replace shelved files",
    );
  }
  constructor(
    private s: Session,
    private changeEditor: ChangeEditor,
  ) {}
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
  async pickChange(
    cwd: string,
    includeDefault = false,
    title = "Select a pending changelist",
    status: "pending" | "shelved" = "pending",
  ) {
    const [info] = await this.s.query(cwd, ["info"]);
    const rows = await this.s.query(cwd, [
      "changes",
      "-l",
      "-s",
      status,
      "-u",
      info.userName,
      "-c",
      info.clientName,
    ]);
    const choices = rows.map((r) => ({
      label: "#" + r.change,
      description: firstLine(r.desc),
      detail: (r.desc ?? "").trim().split(/\r?\n/).slice(1).join("\n").trim(),
      id: r.change,
    }));
    if (includeDefault)
      choices.unshift({
        label: "Default changelist",
        description: "",
        detail: "",
        id: "default",
      });
    if (!choices.length)
      throw new Error(
        status === "shelved"
          ? "No shelves belong to this user and workspace."
          : "Create a numbered pending changelist in this workspace, then try again.",
      );
    return (
      await this.s.pages.pick(choices, {
        title,
        matchOnDescription: true,
        matchOnDetail: true,
      })
    )?.id;
  }
  async file(action: string, arg?: v.Uri | Item) {
    const uri = await this.s.currentFile(
      arg instanceof v.Uri ? arg : undefined,
    );
    const cwd = await this.s.directoryFor(uri);
    const file = localSpec(uri.fsPath);
    const overwritesFile = [
      "delete",
      "revert",
      "sync",
      "rename",
      "syncRevision",
      "resolveFile",
    ].includes(action);
    const checkWorkingFile = () => {
      if (
        overwritesFile &&
        v.workspace.textDocuments.some(
          (d) => d.isDirty && d.uri.toString() === uri.toString(),
        )
      )
        throw new Error(
          "Save or discard the unsaved editor changes before updating this file on disk.",
        );
    };
    checkWorkingFile();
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
      const cl = await this.pickChange(
        cwd,
        true,
        "Move " + path.basename(uri.fsPath) + " to changelist",
      );
      if (!cl) return;
      args = ["reopen", "-c", cl, file];
    }
    if (action === "rename") {
      const target = await this.s.pages.input({
        title: "Move opened file",
        prompt: "New file name",
        actionLabel: "Move file",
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
      const id = await this.s.pages.input({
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
    checkWorkingFile();
    await this.perform(cwd, args, "Perforce · " + action);
  }
  private async pickShelf(cwd: string) {
    const rows = await this.s.query(cwd, [
      "changes",
      "-l",
      "-s",
      "shelved",
      "-m",
      "200",
    ]);
    return (
      await this.s.pages.pick(
        rows.map((r) => ({
          label: "#" + r.change,
          description: r.user + " · " + firstLine(r.desc),
          detail: (r.desc ?? "")
            .trim()
            .split(/\r?\n/)
            .slice(1)
            .join("\n")
            .trim(),
          id: r.change,
        })),
        { title: "Choose a shelf to unshelve", matchOnDescription: true },
      )
    )?.id;
  }
  confirmUnshelve(title: string, detail: string) {
    return confirm(title, detail, "Unshelve selected files");
  }
  async unshelveSelected(id?: string, initialDepot?: string) {
    const cwd = await this.s.directory();
    if (!cwd) return;
    const connection = this.s.connectionId;
    id ??= await this.pickShelf(cwd);
    if (!id) return;
    if (!/^[1-9]\d*$/.test(id)) throw new Error("Select a numbered shelf.");
    if (this.s.connectionId !== connection)
      throw new Error(
        "The Perforce connection changed. Select the shelf again.",
      );
    const destination = await this.pickChange(
      cwd,
      true,
      "Unshelve files from #" + id + " into changelist",
    );
    if (!destination) return;
    if (this.s.connectionId !== connection)
      throw new Error(
        "The Perforce connection changed. Select the shelf again.",
      );
    await unshelveSelected(
      this.s,
      cwd,
      id,
      destination,
      (title, detail) => this.confirmUnshelve(title, detail),
      initialDepot,
    );
  }
  private checkConnection(expected: number) {
    if (this.s.connectionId !== expected)
      throw new Error(
        "The Perforce connection changed. Review the operation again.",
      );
  }
  async change(action: string, id?: string, message?: string) {
    const cwd = await this.s.directory();
    if (!cwd) return;
    const connection = this.s.connectionId;
    if (action === "newChange") return this.changeEditor.open(cwd, "new");
    if (!id && action === "unshelve") {
      id = await this.pickShelf(cwd);
    } else if (!id) {
      const titles: Record<string, string> = {
        editChange: "Edit changelist",
        deleteChange: "Delete empty changelist",
        submit: "Select changelist to submit",
        shelve: "Select changelist to shelve",
        replaceShelf: "Select shelf to replace",
        deleteShelf: "Select shelf to delete",
      };
      id = await this.pickChange(
        cwd,
        action === "submit",
        titles[action],
        action === "replaceShelf" ? "shelved" : "pending",
      );
    }
    if (!id) return;
    if (id !== "default" && !/^[1-9]\d*$/.test(id))
      throw new Error("Select a numbered changelist.");
    if (action === "editChange") {
      return this.changeEditor.open(cwd, id);
    }
    if (action === "unshelve") {
      this.checkConnection(connection);
      const dest = await this.pickChange(
        cwd,
        true,
        "Unshelve #" + id + " into changelist",
      );
      if (!dest) return;
      this.checkConnection(connection);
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
      ) {
        this.checkConnection(connection);
        await this.perform(
          cwd,
          ["unshelve", "-s", id, "-c", dest],
          "Unshelve changelist",
        );
      }
      return;
    }
    if (action === "replaceShelf")
      return openShelfReview(this.s, cwd, id, this);
    const actions: Record<string, string[]> = {
      shelve: ["shelve", "-c", id],
      deleteShelf: ["shelve", "-d", "-c", id],
      deleteChange: ["change", "-d", id],
      submit: ["submit", "-c", id],
    };
    if (!actions[action]) throw new Error("Unknown changelist action.");
    if (action === "submit" && id === "default") {
      const description =
        message ??
        (await this.s.pages.input({
          title: "Submit the default changelist",
          prompt: "Submit description",
          multiline: true,
          actionLabel: "Review submission",
        }));
      if (!description?.trim()) return;
      actions.submit = ["submit", "-d", description];
    }
    const label: Record<string, string> = {
      submit: "Submit",
      shelve: "Shelve",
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
  confirmPreview(label: string, detail: string) {
    return confirm(label, detail);
  }
  async preview(
    operation: "reconcile" | "resolve" | "sync",
    uri?: v.Uri,
    entireWorkspace = false,
  ) {
    const cwd =
      uri?.scheme === "file"
        ? await this.s.directoryFor(uri)
        : await this.s.directory();
    if (!cwd) return;
    const connection = this.s.connectionId;
    const fileTarget = uri?.scheme === "file" && uri.fsPath !== cwd;
    const scope = fileTarget
      ? localSpec(uri.fsPath)
      : entireWorkspace || (operation === "sync" && uri?.scheme !== "file")
        ? "//" + this.s.info.clientName + "/..."
        : localSpec(cwd) + path.sep + "...";
    const previewArgs = [
      operation,
      "-n",
      ...(operation === "sync"
        ? ["-m", "501"]
        : operation === "reconcile"
          ? ["-f"]
          : []),
      scope,
    ];
    const output = await this.s.query(cwd, previewArgs);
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
      action: r.action,
      localPath: r.clientFile,
      spec:
        operation === "sync"
          ? syncTarget(r)
          : r.depotFile ||
            (r.clientFile && !r.clientFile.startsWith("//")
              ? localSpec(r.clientFile)
              : r.clientFile),
    }));
    const selected = await this.s.pages.pick(choices, {
      canPickMany: true,
      actionLabel: operation === "sync" ? "Review sync" : "Review " + operation,
      title:
        operation === "sync"
          ? "Incoming revisions · " + syncSummary(rows, limited)
          : operation === "reconcile"
            ? (entireWorkspace
                ? "Reconcile entire workspace"
                : "Reconcile offline work") +
              " · " +
              scope
            : "Resolve files",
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
            await this.s.pages.pick(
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
      !(await this.confirmPreview(
        "Apply " +
          operation +
          " to " +
          specs.length +
          (specs.length === 1 ? " file?" : " files?"),
        (operation === "reconcile" ? "Scope: " + scope + "\n\n" : "") +
          specs.slice(0, 20).join("\n"),
      ))
    )
      return;
    this.checkConnection(connection);
    if (operation === "reconcile") {
      // Recheck action and mapping after review. Each write names only a checked file.
      const current = new Map(
        (await this.s.query(cwd, previewArgs)).map((row) => [
          row.depotFile,
          row,
        ]),
      );
      for (const row of selected) {
        const live = current.get(row.spec);
        if (
          !live ||
          live.action !== row.action ||
          live.clientFile !== row.localPath
        )
          throw new Error(
            "The reconcile preview changed. Review the files again.",
          );
      }
      const literalAdds = selected.filter(
        (row) =>
          row.action === "add" && /[%@#*]|\.\.\./.test(row.localPath ?? ""),
      );
      const special = new Set(literalAdds.map((row) => row.spec));
      const ordinary = specs.filter((spec) => !special.has(spec));
      try {
        this.checkConnection(connection);
        if (ordinary.length)
          await this.perform(
            cwd,
            ["reconcile", ...ordinary],
            "Reconcile files",
          );
        this.checkConnection(connection);
        // reconcile interprets wildcards in new filenames. add -f takes these as literal local names.
        if (literalAdds.length)
          await this.perform(
            cwd,
            ["add", "-f", ...literalAdds.map((row) => row.localPath)],
            "Reconcile added files",
          );
      } catch (error) {
        this.s.changed.fire();
        throw error;
      }
      return;
    }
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
    await this.perform(
      cwd,
      [operation, ...(flag ? [flag] : []), ...specs],
      "Perforce · " + operation,
    );
  }
  private async branchForm(cwd: string, name: string, existing: boolean) {
    const issue = branchNameIssue(name);
    if (issue) throw new Error(issue);
    const text = await this.s.raw(cwd, ["branch", "-o", name]);
    // branch -o returns a template for an unknown name. Only saved mappings have Update.
    const saved = /^Update:[ \t]*\S/m.test(text);
    if (saved !== existing)
      throw new Error(
        existing
          ? "Branch mapping no longer exists: " + name
          : "A branch mapping already uses this name: " + name,
      );
    return text;
  }

  async newBranch(cwd: string, source?: string) {
    if (!cwd) return;
    const copy =
      source === undefined
        ? undefined
        : await this.branchForm(cwd, source, true);
    let draft: { name: string; template: string } | undefined;
    const name = await this.s.pages.input({
      title: source ? "Duplicate branch mapping" : "New branch mapping",
      prompt: "New branch mapping name",
      value: source ? source + "-copy" : undefined,
      actionLabel: "Open form",
      validateInput: async (candidate) => {
        try {
          draft = {
            name: candidate,
            template: await this.branchForm(cwd, candidate, false),
          };
        } catch (e) {
          return e instanceof Error ? e.message : String(e);
        }
      },
    });
    if (!name) return;
    const template =
      draft?.name === name
        ? draft.template
        : await this.branchForm(cwd, name, false);
    let text = template;
    if (copy !== undefined) {
      const owner = /^Owner:[^\r\n]+/m.exec(template);
      if (!owner) throw new Error("The new branch form has no Owner.");
      text = copy
        .replace(/^Branch:[^\r\n]*/m, () => "Branch:\t" + name)
        .replace(/^Owner:[^\r\n]*/m, () => owner[0])
        .replace(/^(?:Update|Access):[^\n]*\n(?:\r?\n)?/gm, "");
    }
    return this.openSpec("branch", name, cwd, text);
  }

  async spec(type: string, id: string, cwd: string) {
    if (type === "change") return this.changeEditor.open(cwd, id);
    if (
      !["client", "branch", "stream", "label", "job"].includes(type) ||
      !id ||
      id.startsWith("-")
    )
      throw new Error("Invalid specification.");
    const text =
      type === "branch"
        ? await this.branchForm(cwd, id, true)
        : await this.s.raw(cwd, [type, "-o", id]);
    return this.openSpec(type, id, cwd, text, text);
  }
  private async openSpec(
    type: string,
    id: string,
    cwd: string,
    text: string,
    original?: string,
  ) {
    const doc = await v.workspace.openTextDocument({
      content: text,
      language: "plaintext",
    });
    this.forms.set(doc.uri.toString(), {
      cwd,
      type,
      identity: id,
      original,
    });
    const editor = await v.window.showTextDocument(doc, { preview: false });
    if (original === undefined && type === "branch") {
      const view = /^View:[^\n]*\n[ \t]*/m.exec(text);
      if (view) {
        const start = doc.positionAt(view.index + view[0].length);
        editor.selection = new v.Selection(
          start,
          doc.lineAt(start.line).range.end,
        );
        editor.revealRange(editor.selection);
      }
    }
    void v.window.showInformationMessage(
      "Edit this form, then run “P4 Workbench: Apply Edited Specification”.",
    );
    return editor;
  }
  forget(doc: v.TextDocument) {
    this.forms.delete(doc.uri.toString());
  }
  isForm(doc?: v.TextDocument) {
    return !!doc && this.forms.has(doc.uri.toString());
  }
  async applySpec(ask = confirm) {
    const doc = v.window.activeTextEditor?.document;
    const form = doc && this.forms.get(doc.uri.toString());
    if (!doc || !form)
      throw new Error("Open a Perforce specification from P4 Workbench first.");
    const text = doc.getText();
    const key = form.type[0].toUpperCase() + form.type.slice(1);
    const fields = [
      ...text.matchAll(new RegExp("^" + key + ":[ \\t]*([^\\r\\n]*)", "gm")),
    ];
    if (fields.length !== 1 || fields[0][1].trim() !== form.identity)
      throw new Error("Keep the identity of this specification unchanged.");
    const lock = form.type + ":" + form.identity.toLowerCase();
    if (this.applying.has(lock))
      throw new Error("This specification already has an update in progress.");
    this.applying.add(lock);
    try {
      const create = form.original === undefined;
      const label = create
        ? "Create branch mapping " + form.identity + "?"
        : "Apply changes to " + form.type + " " + form.identity + "?";
      if (
        !(await ask(
          label,
          "This updates the specification on the Perforce server.",
        ))
      )
        return;
      if (doc.isClosed || doc.getText() !== text)
        throw new Error(
          "The draft changed. Review the current form and apply again.",
        );
      if (form.original === undefined) {
        await this.branchForm(form.cwd, form.identity, false);
      } else {
        const comparable = (raw: string) => raw.replace(/^Access:.*$/gm, "");
        const latest = await this.s.raw(form.cwd, [
          form.type,
          "-o",
          form.identity,
        ]);
        if (comparable(latest) !== comparable(form.original))
          throw new Error(
            "The server specification changed. Reopen it before applying edits.",
          );
      }
      await this.perform(
        form.cwd,
        [form.type, "-i"],
        create ? "Create branch mapping" : "Update specification",
        text,
      );
      this.forms.delete(doc.uri.toString());
      await v.commands.executeCommand(
        "setContext",
        "p4Workbench.editingSpec",
        this.isForm(v.window.activeTextEditor?.document),
      );
    } finally {
      this.applying.delete(lock);
    }
  }
}
