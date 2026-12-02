import * as v from "vscode";

interface Section {
  title: string;
  properties: Record<string, { scope: string }>;
}

export function effectiveSettings(sections: Section[], resource?: v.Uri) {
  return sections.flatMap(({ title, properties }) =>
    Object.entries(properties).map(([key, { scope }]) => {
      const settings = v.workspace.getConfiguration(
        undefined,
        scope === "machine" ? undefined : resource,
      );
      const inspected = settings.inspect(key);
      const levels = [
        ...(scope === "machine"
          ? []
          : [
              ["Folder", inspected?.workspaceFolderValue],
              ["Workspace", inspected?.workspaceValue],
            ]),
        ["User", inspected?.globalValue],
        ["Default", inspected?.defaultValue],
      ].filter(([, value]) => value !== undefined);
      const source = String(levels[0]?.[0] ?? "Default");
      const overridden = levels.slice(1).filter(([name]) => name !== "Default");
      const description = String(settings.get(key) ?? "") || "(empty)";
      return {
        label: key.slice("p4Workbench.".length),
        description,
        detail: [
          title,
          source +
            (overridden.length
              ? " overrides " + overridden.map(([name]) => name).join(" and ")
              : ""),
        ].join(" · "),
        key,
      };
    }),
  );
}

export async function inspectSettings(
  context: v.ExtensionContext,
  fallback: string,
  resource?: v.Uri,
) {
  const active = v.window.activeTextEditor?.document.uri;
  resource ??=
    active?.scheme === "file" && v.workspace.getWorkspaceFolder(active)
      ? active
      : fallback
        ? v.Uri.file(fallback)
        : v.workspace.workspaceFolders?.[0]?.uri;
  const folders = v.workspace.workspaceFolders ?? [];
  if (folders.length > 1) {
    const folder = await v.window.showWorkspaceFolderPick({
      placeHolder: "Choose the folder whose Perforce settings to inspect",
    });
    if (!folder) return;
    resource = folder.uri;
  }
  const name = resource && v.workspace.getWorkspaceFolder(resource)?.name;
  const choice = await v.window.showQuickPick(
    effectiveSettings(
      context.extension.packageJSON.contributes.configuration,
      resource,
    ),
    {
      title: "Effective P4 Workbench Settings" + (name ? " · " + name : ""),
      placeHolder: "Select a setting to edit it in Settings",
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );
  if (choice)
    return v.commands.executeCommand(
      "workbench.action.openSettings",
      "@id:" + choice.key,
    );
}
