import * as v from "vscode";

type Choice = string | v.QuickPickItem;
type PickOptions = v.QuickPickOptions & { actionLabel?: string };
type InputOptions = v.InputBoxOptions & {
  actionLabel?: string;
  multiline?: boolean;
};
type PickPage = {
  kind: "pick";
  title: string;
  action: string;
  prompt?: string;
  placeholder?: string;
  multiple: boolean;
  items: Array<{
    label: string;
    description?: string;
    detail?: string;
    picked?: boolean;
  }>;
};
type InputPage = {
  kind: "input";
  title: string;
  action: string;
  prompt?: string;
  placeholder?: string;
  value?: string;
  multiline?: boolean;
  password?: boolean;
};

/** A choice belongs to its editor tab. Closing that tab cancels only that choice. */
export class SelectionPages implements v.Disposable {
  private readonly panels = new Set<v.WebviewPanel>();
  constructor(private readonly extensionUri: v.Uri) {}

  dispose() {
    for (const panel of this.panels) panel.dispose();
  }

  pick<T extends Choice>(
    items: readonly T[],
    options: PickOptions & { canPickMany: true },
  ): Promise<T[] | undefined>;
  pick<T extends Choice>(
    items: readonly T[],
    options: PickOptions & { canPickMany?: false },
  ): Promise<T | undefined>;
  pick<T extends Choice>(
    items: readonly T[],
    options: PickOptions,
  ): Promise<T | T[] | undefined>;
  pick<T extends Choice>(items: readonly T[], options: PickOptions) {
    const choices = [...items];
    const page: PickPage = {
      kind: "pick",
      title: options.title ?? "Select an item",
      action: options.actionLabel ?? "Continue",
      prompt: options.prompt,
      placeholder: options.placeHolder,
      multiple: !!options.canPickMany,
      items: choices.map((item) =>
        typeof item === "string"
          ? { label: item }
          : {
              label: item.label,
              description: item.description,
              detail: item.detail,
              picked: item.picked,
            },
      ),
    };
    return this.open<T | T[]>(page, (value) => {
      if (
        !Array.isArray(value) ||
        !value.length ||
        (!page.multiple && value.length !== 1) ||
        value.length > choices.length ||
        new Set(value).size !== value.length ||
        !value.every(
          (index) =>
            Number.isSafeInteger(index) && index >= 0 && index < choices.length,
        )
      ) {
        throw new Error("Select a listed item to continue.");
      }
      return page.multiple
        ? value.map((index) => choices[index])
        : choices[value[0]];
    });
  }

  input(options: InputOptions): Promise<string | undefined> {
    const page: InputPage = {
      kind: "input",
      title: options.title ?? "Enter a value",
      action: options.actionLabel ?? "Continue",
      prompt: options.prompt,
      placeholder: options.placeHolder,
      value: options.value,
      multiline: options.multiline,
      password: options.password,
    };
    return this.open(page, async (value) => {
      if (
        typeof value !== "string" ||
        value.includes("\0") ||
        (!page.multiline && /[\r\n]/.test(value))
      ) {
        throw new Error("Enter a valid value.");
      }
      const issue = await options.validateInput?.(value);
      if (typeof issue === "string" && issue) throw new Error(issue);
      if (
        issue &&
        typeof issue === "object" &&
        issue.severity === v.InputBoxValidationSeverity.Error
      ) {
        throw new Error(issue.message);
      }
      return value;
    });
  }

  private open<T>(
    page: PickPage | InputPage,
    read: (value: unknown) => T | Promise<T>,
  ): Promise<T | undefined> {
    const media = v.Uri.joinPath(this.extensionUri, "media");
    const panel = v.window.createWebviewPanel(
      "p4Workbench.selection",
      page.title,
      v.ViewColumn.Active,
      {
        enableScripts: true,
        localResourceRoots: [media],
      },
    );
    this.panels.add(panel);
    const web = panel.webview;
    const resource = (name: string) =>
      web.asWebviewUri(v.Uri.joinPath(media, name));
    panel.iconPath = v.Uri.joinPath(media, "workbench.svg");
    return new Promise((resolve) => {
      let submitting = false;
      panel.onDidDispose(() => {
        this.panels.delete(panel);
        resolve(undefined);
      });
      web.onDidReceiveMessage(async (message) => {
        if (message?.type === "ready") {
          await web.postMessage({ type: "page", page });
        } else if (message?.type === "cancel") {
          panel.dispose();
        } else if (message?.type === "submit" && !submitting) {
          submitting = true;
          try {
            const value = await read(message.value);
            if (this.panels.has(panel)) {
              resolve(value);
              panel.dispose();
            }
          } catch (error) {
            if (this.panels.has(panel))
              await web.postMessage({
                type: "invalid",
                error: error instanceof Error ? error.message : String(error),
              });
          } finally {
            submitting = false;
          }
        }
      });
      web.html = `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; script-src ${web.cspSource};"><title>P4 Workbench</title>
        <link rel="stylesheet" href="${resource("selection.css")}"></head><body><main>
        <h1 id="title"></h1><form id="form" aria-labelledby="title"><div id="fields"></div>
        <p id="error" role="alert"></p><footer><button id="apply" type="submit" hidden></button>
        <button id="cancel" type="button">Cancel</button></footer></form></main><script src="${resource("selection.js")}"></script></body></html>`;
    });
  }
}
