# P4 Workbench TODOs

## Official extension workflow coverage

Reviewed December 1, 2026 against P4 Workbench 0.7.0 and the local 0.8 preview. The eight workflows come from the [official P4 for VS Code listing](https://marketplace.visualstudio.com/items?itemName=PerforceSoftware.p4vscode).

### 1. Pending changelists in Source Control

Shipped commands create numbered changelists, edit their descriptions and full specifications, delete empty changes, move files individually, submit numbered or default changes, and revert individual files. The local preview adds moving several files together. Shelved files have an S badge.

- [ ] Add a quick rename action that edits the description’s first line while preserving the changelist number and remaining description.
- [ ] Add ascending and descending changelist order. Mark collapsed changelist groups that contain shelves. Verify both orders after a refresh and after deleting a shelf.
- [ ] Preview and revert all opened files belonging to one changelist from its group menu. Verify other changelists, shelved copies, and unsaved buffers are protected. [Changelist display and ordering](https://help.perforce.com/helix-core/integrations-plugins/p4vscode/current/Content/P4VSCode/view_and_display_changelists.html)

### 2. Shelving and unshelving

Shipped commands shelve into a numbered change, review a replacement, and unshelve a whole shelf into the active client. Other users’ visible shelves are accessible from the Shelved tree. The local preview adds a checklist, including linked rename paths.

- [ ] Expose whole-shelf and selected-file unshelve on the native SCM changelist group when it contains a shelf. Preselect the relevant path when invoked on an SCM shelf file row.
- [ ] Verify resuming work on a second machine pointed at the same P4 Server. The automated peer-shelf fixture exercises two users and client roots on one host. [Shelving workflows](https://help.perforce.com/helix-core/integrations-plugins/p4vscode/current/Content/P4VSCode/shelve_and_unshelve_changes.html)

### 3. Line annotation

The editor toolbar, Explorer submenu, and Command Palette open annotation. The rich view shows authors and originating changelist numbers, follows local edits, and offers hover details. Raw annotate output includes file revision information.

- [ ] Show the origin file revision alongside the author and changelist in the rich view. Check an integrated line and an unsaved local line.
- [ ] Add **P4 Annotate** to the editor tab’s right-click menu. Verify that invoking it on a background tab annotates that tab’s file.

### 4. File history and revision comparison

Source Control opens paginated file history. The existing actions compare adjacent revisions, compare two depot revisions, or compare the working file with its synced or head revision.

- [ ] Add **Compare with Working Copy** to each history revision. Verify an older revision loaded on a later page against an unsaved working copy whose synced and head revisions differ. Opening the diff must preserve the working file and its synced revision.

### 5. Offline reconcile

The SCM toolbar and Command Palette preview offline adds, edits, and deletes, then apply the checked paths. The preview starts at the connected directory, which can be below the client root.

- [ ] Offer explicit workspace-wide reconcile from a nested connection, and show its scope before applying. Test offline adds, edits, deletes, ignored paths and an edited sibling directory. Verify cancel and partial selection against the server’s opened files.

### 6. File automation

Edit, add, and delete are available as manual commands.

- [ ] Add independent opt-in settings for checkout on save, marking a new file for add, and marking a removed file for delete. Honor folder-level settings in a multi-root window. Test repeated saves, failed checkouts, ignored paths and operations outside the connected client. [File automation settings](https://help.perforce.com/helix-core/integrations-plugins/p4vscode/current/Content/P4VSCode/settings_reference.html)

### 7. Connection status and ticket renewal

The extension reads the CLI connection and ticket configuration. The status item identifies the stream or client, its tooltip includes user and server information, and clicking it opens the connection picker.

- [ ] Show active port, user and client together. Distinguish reachability from authentication and surface valid, missing and expired tickets.
- [ ] Let the user authenticate from the status item and resume the current workspace. Exercise expiry and a failed login on a ticket-required test server, and confirm credentials stay out of settings and logs. [Connection and login](https://help.perforce.com/helix-core/integrations-plugins/p4vscode/current/Content/P4VSCode/configure.html)

### 8. Settings discovery and precedence

The settings command opens one extension section with three options for the P4 executable, review URL, and visual tool executable.

- [ ] Organize applicable settings under Connection, File Automation, Changelists & Workspace, Diff & Code Review, Explorer & UI, and Performance & Debug as those options become available.
- [ ] Indicate when a workspace or folder overrides a user setting. Verify the displayed value matches the value used by commands, including fallback after removing the override. Preserve machine-only scope for executable paths.
