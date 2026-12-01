import * as v from "vscode";
import { createHash, randomUUID } from "node:crypto";
import { changeForm } from "./p4";
import { Session, command } from "./session";

const language = "depot-changespec";
const placeholder = "<enter description here>";

interface Draft {
  cwd: string;
  scope: string;
  id: string;
  originalHash: string;
  created?: string;
}

function digest(text: string) {
  return createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
}

function draftTabs(uri: v.Uri) {
  return v.window.tabGroups.all
    .flatMap((group) => group.tabs)
    .filter(
      (tab) =>
        tab.input instanceof v.TabInputText &&
        tab.input.uri.toString() === uri.toString(),
    );
}

function descriptionRange(doc: v.TextDocument) {
  const field = /^Description:[^\n]*\n[ \t]*/m.exec(doc.getText());
  if (!field) return new v.Selection(0, 0, 0, 0);
  const offset = field.index + field[0].length;
  const start = doc.positionAt(offset);
  const end = doc.getText().startsWith(placeholder, offset)
    ? doc.positionAt(offset + placeholder.length)
    : start;
  return new v.Selection(start, end);
}

export class ChangeEditor implements v.Disposable {
  private readonly pending = new Set<string>();
  private readonly savePrompts = new Set<string>();
  private readonly opening = new Map<string, Promise<v.TextEditor>>();
  private readonly subscriptions: v.Disposable[];

  constructor(private readonly s: Session) {
    this.subscriptions = [
      v.languages.registerFoldingRangeProvider(
        { language },
        {
          provideFoldingRanges(doc) {
            const ranges: v.FoldingRange[] = [];
            for (let i = 0; i < doc.lineCount; i++) {
              const text = doc.lineAt(i).text;
              const comment = text.startsWith("#");
              if (!comment && !/^[\w-]+:/.test(text)) continue;
              const start = i;
              const continuation = comment ? /^#/ : /^[ \t]/;
              while (
                i + 1 < doc.lineCount &&
                continuation.test(doc.lineAt(i + 1).text)
              )
                i++;
              if (i > start)
                ranges.push(
                  new v.FoldingRange(
                    start,
                    i,
                    comment ? v.FoldingRangeKind.Comment : undefined,
                  ),
                );
            }
            return ranges;
          },
        },
      ),
      v.languages.registerCodeLensProvider(
        { language },
        {
          provideCodeLenses: (doc) => {
            const draft = this.draft(doc.uri);
            if (!draft) return [];
            const line = descriptionRange(doc).start.line;
            const range = doc.lineAt(Math.max(0, line - 1)).range;
            return [
              new v.CodeLens(
                range,
                command(
                  "applyChangeSpec",
                  draft.id === "new" ? "Create Changelist" : "Apply Changes",
                  doc.uri,
                ),
              ),
              new v.CodeLens(
                range,
                command("refreshChangeSpec", "Refresh from Perforce", doc.uri),
              ),
            ];
          },
        },
      ),
      v.workspace.onWillSaveTextDocument(({ document, reason }) => {
        const key = document.uri.toString();
        if (
          reason !== v.TextDocumentSaveReason.Manual ||
          this.pending.has(key) ||
          this.opening.has(key) ||
          this.savePrompts.has(key)
        )
          return;
        const draft = this.draft(document.uri);
        if (!draft || draft.created !== undefined) return;
        this.savePrompts.add(key);
        const version = document.version;
        void v.window
          .showInformationMessage(
            draft.id === "new"
              ? "Create this changelist on the server?"
              : "Apply this draft to #" + draft.id + "?",
            "Apply Now",
          )
          .then((choice) => {
            this.savePrompts.delete(key);
            if (choice && !document.isClosed && version === document.version)
              void this.apply(document.uri).catch((e) => this.s.report(e));
          });
      }),
    ];
  }

  dispose() {
    this.subscriptions.forEach((item) => item.dispose());
  }

  private draft(uri: v.Uri) {
    return this.s.state.workspaceState.get<Draft>(
      "changeDraft:" + uri.toString(),
    );
  }

  private store(uri: v.Uri, draft: Draft) {
    return this.s.state.workspaceState.update(
      "changeDraft:" + uri.toString(),
      draft,
    );
  }

  private async scope(cwd: string) {
    const [info] = await this.s.query(cwd, ["info"]);
    if (!info?.clientName || !info.userName || !info.serverAddress)
      throw new Error(
        "Perforce could not identify the server, user, and workspace for this draft.",
      );
    return createHash("sha256")
      .update(
        JSON.stringify([
          cwd,
          info.serverID,
          info.serverAddress,
          info.clientName,
          info.userName,
        ]),
      )
      .digest("hex");
  }

  private async serverForm(cwd: string, id: string) {
    const text = await this.s.raw(cwd, [
      "change",
      "-o",
      ...(id === "new" ? [] : [id]),
    ]);
    return id === "new" ? changeForm(text, placeholder, true) : text;
  }

  async open(cwd: string, id: string): Promise<v.TextEditor> {
    if (id !== "new" && !/^[1-9]\d*$/.test(id))
      throw new Error("Select a numbered changelist.");
    const root = this.s.state.storageUri;
    if (!root) throw new Error("Open a workspace folder to edit a changelist.");
    const scope = await this.scope(cwd);
    const folder = v.Uri.joinPath(root, "change-drafts", scope);
    const generation = this.s.state.workspaceState.get<string>(
      "newDraft:" + scope,
      "first",
    );
    const uri =
      id === "new"
        ? v.Uri.joinPath(folder, generation, "New Changelist.changespec")
        : v.Uri.joinPath(folder, "#" + id + ".changespec");
    const existing = this.opening.get(uri.toString());
    if (existing) return existing;
    const pending = this.openDraft(uri, { cwd, scope, id, originalHash: "" });
    this.opening.set(uri.toString(), pending);
    try {
      return await pending;
    } finally {
      this.opening.delete(uri.toString());
    }
  }

  private async openDraft(uri: v.Uri, draft: Draft) {
    const stored = this.draft(uri);
    const open = draftTabs(uri).length > 0;
    if (!stored) {
      const text = await this.serverForm(draft.cwd, draft.id);
      await v.workspace.fs.createDirectory(v.Uri.joinPath(uri, ".."));
      await v.workspace.fs.writeFile(uri, Buffer.from(text));
      await this.store(uri, { ...draft, originalHash: digest(text) });
    }
    const doc = await v.workspace.openTextDocument(uri);
    if (
      stored &&
      !open &&
      !doc.isDirty &&
      stored.id !== "new" &&
      !this.pending.has(uri.toString()) &&
      digest(doc.getText()) === stored.originalHash
    ) {
      const version = doc.version;
      const current = await this.serverForm(stored.cwd, stored.id);
      const originalHash = digest(current);
      if (doc.version === version && originalHash !== stored.originalHash) {
        await this.replace(doc, current);
        await this.store(uri, { ...stored, originalHash });
      }
    }
    const editor = await v.window.showTextDocument(doc, { preview: false });
    editor.options = { insertSpaces: false };
    if (!open) {
      if (
        doc.lineAt(0).text.startsWith("#") &&
        v.window.activeTextEditor === editor
      ) {
        await v.commands.executeCommand("editor.fold", {
          selectionLines: [0],
          levels: 1,
        });
      }
      editor.selection = descriptionRange(doc);
      const header = /^Change:/m.exec(doc.getText());
      const first = header
        ? doc.positionAt(header.index)
        : editor.selection.start;
      editor.revealRange(
        new v.Range(first, first),
        v.TextEditorRevealType.AtTop,
      );
      editor.revealRange(editor.selection, v.TextEditorRevealType.Default);
    }
    return editor;
  }

  private async edit(
    uri: v.Uri | undefined,
    action: (doc: v.TextDocument, draft: Draft) => Promise<void>,
  ) {
    uri ??= v.window.activeTextEditor?.document.uri;
    const draft = uri && this.draft(uri);
    if (!uri || !draft)
      throw new Error("Open a changelist draft from Source Control.");
    const key = uri.toString();
    if (this.pending.has(key)) return;
    this.pending.add(key);
    try {
      if ((await this.scope(draft.cwd)) !== draft.scope)
        throw new Error(
          "This draft belongs to a different Perforce connection. Restore the original server, user, and client.",
        );
      if (draft.created !== undefined) {
        if (draft.created) await this.open(draft.cwd, draft.created);
        else
          throw new Error(
            "Perforce accepted this draft. Check Perforce Output for the assigned number.",
          );
        return;
      }
      await action(await v.workspace.openTextDocument(uri), draft);
    } finally {
      this.pending.delete(key);
    }
  }

  private async replace(doc: v.TextDocument, text: string) {
    if (doc.getText() !== text) {
      const edit = new v.WorkspaceEdit();
      edit.replace(
        doc.uri,
        new v.Range(new v.Position(0, 0), doc.positionAt(doc.getText().length)),
        text,
      );
      if (!(await v.workspace.applyEdit(edit)))
        throw new Error("Could not update the open changelist draft.");
    }
    if (doc.isDirty && !(await doc.save()))
      throw new Error("Could not save the changelist draft.");
  }

  async refresh(uri?: v.Uri) {
    return this.edit(uri, async (doc, draft) => {
      const version = doc.version;
      const text = await this.serverForm(draft.cwd, draft.id);
      if (
        digest(doc.getText()) !== draft.originalHash &&
        doc.getText() !== text
      ) {
        const ok = await v.window.showWarningMessage(
          "Replace your changelist draft with the server version?",
          { modal: true },
          "Replace Draft",
        );
        if (!ok) return;
      }
      if (version !== doc.version)
        throw new Error(
          "The draft changed during refresh. Refresh again to replace it.",
        );
      await this.replace(doc, text);
      await this.store(doc.uri, { ...draft, originalHash: digest(text) });
    });
  }

  async apply(uri?: v.Uri) {
    return this.edit(uri, async (doc, draft) => {
      if (doc.isDirty && !(await doc.save()))
        throw new Error("Could not save the changelist draft.");
      const text = doc.getText();
      const version = doc.version;
      const identity = /^Change:[ \t]*([^\s]+)[ \t]*\r?$/m.exec(text)?.[1];
      if (identity !== draft.id)
        throw new Error("Keep the Change field unchanged.");
      const description = /^Description:[^\S\n]*\n((?:[ \t][^\n]*(?:\n|$))*)/m
        .exec(text)?.[1]
        ?.trim();
      if (!description || description === placeholder)
        throw new Error("Enter a changelist description before applying.");
      if (
        draft.id !== "new" &&
        digest(await this.serverForm(draft.cwd, draft.id)) !==
          draft.originalHash
      )
        throw new Error(
          "The server changelist changed. Refresh the draft before applying.",
        );
      if (doc.version !== version)
        throw new Error(
          "The draft changed during validation. Apply again to use the latest text.",
        );
      const output = await this.s.raw(draft.cwd, ["change", "-i"], {
        input: text,
      });
      this.s.output.appendLine(output.trim());
      this.s.changed.fire();
      void v.window.setStatusBarMessage("$(check) " + output.trim(), 5000);

      if (draft.id === "new") {
        // The write succeeded. Retire this draft before another read or UI operation can fail.
        const created = /^Change ([1-9]\d*)\b/m.exec(output)?.[1] ?? "";
        await this.store(doc.uri, { ...draft, created });
        await this.s.state.workspaceState.update(
          "newDraft:" + draft.scope,
          randomUUID(),
        );
        if (!created)
          throw new Error(
            "Changelist created. See Perforce Output for the assigned number.",
          );
        if (doc.version !== version) {
          void v.window.showInformationMessage(
            "Created #" +
              created +
              ". Your later edits remain in this draft and can be copied into the numbered changelist.",
          );
          return;
        }
        const tabs = draftTabs(doc.uri);
        if (v.window.activeTextEditor?.document === doc)
          await this.open(draft.cwd, created);
        if (doc.version === version && !doc.isDirty) {
          await v.window.tabGroups.close(tabs, true);
          if (doc.isClosed && !doc.isDirty && doc.version === version)
            await v.workspace.fs.delete(doc.uri);
        }
      } else {
        const updated = await this.serverForm(draft.cwd, draft.id);
        await this.store(doc.uri, { ...draft, originalHash: digest(updated) });
        if (doc.version === version) await this.replace(doc, updated);
      }
    });
  }
}
