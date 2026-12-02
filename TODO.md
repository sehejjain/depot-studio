# P4 Workbench workflow coverage

Compared with the [official P4 for VS Code listing](https://marketplace.visualstudio.com/items?itemName=PerforceSoftware.p4vscode). The changes below are in the local 0.8.0 preview.

| Workflow | Available in the preview |
| --- | --- |
| Pending changelists | Create, edit, submit, move files and delete empty changes. Quick rename updates the description’s first line. Numbered groups sort in either direction and indicate shelves when collapsed. Opened files have inline revert. The group’s revert action previews checked paths and keeps rename pairs together. |
| Shelving | Create and review shelves, replace a shelf after reviewing its diff, or unshelve a whole shelf or selected files from a native SCM group. A shelf-file row preselects its own path. Other users’ visible shelves are available through search and the Shelved tree. |
| Line annotation | Annotate the selected line or the whole file from its toolbar or tab. Line highlights, hover details, original depot revisions, authors, and originating changelists follow integrated lines and unsaved edits. Reveal the pointed line’s submitted change from its gutter or hover. |
| File history | Follow paginated revision history, compare two depot revisions, or compare any selected revision with the live working buffer. |
| Offline reconcile | Preview a file, a folder, or the entire connected client. Confirm the selected adds, edits and deletes. The client-wide command includes mapped siblings when the connection starts below the root. |
| File automation | Independently opt into checkout on save, add on creation and delete on removal. VS Code file operations honor folder settings, client mapping and P4IGNORE on add. External filesystem changes are available through reconcile. |
| Connection | Discover a trusted mapped workspace on first launch. The status bar shows port, user, client and authentication status. Password login uses VS Code’s masked input and the configured Perforce ticket store. Interactive identity-provider flows use the workspace terminal. |
| Settings | Six sections cover Connection, File Automation, Changelists & Workspace, Diff & Code Review, Explorer & UI, and Performance & Debug. Inspect effective values and their user, workspace or folder source. Executable paths are machine-scoped. |

## Remaining verification

- [ ] Resume a shelf on two physical machines. A TCP transfer on one Mac verified two users, separate client roots, byte-identical text and binary transfer, preservation of the source shelf, and preservation of unchecked files.
