"use strict";
const vscode = acquireVsCodeApi();
const filter = document.querySelector("#filter");
const rows = Array.from(document.querySelectorAll("tbody tr"));
let selectedKind = "";
function updateFilter() {
  const query = filter.value.trim().toLowerCase();
  let visible = 0;
  for (const row of rows) {
    row.hidden = !(row.dataset.path + " " + row.textContent)
      .toLowerCase()
      .includes(query);
    if (selectedKind && selectedKind !== row.dataset.kind) row.hidden = true;
    if (!row.hidden) visible++;
  }
  document.querySelector("#count").textContent =
    query || selectedKind ? visible + " of " + rows.length + " files" : "";
}
filter.addEventListener("input", updateFilter);
document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.kind) {
    selectedKind =
      selectedKind === button.dataset.kind ? "" : button.dataset.kind;
    for (const chip of document.querySelectorAll("button[data-kind]"))
      chip.setAttribute(
        "aria-pressed",
        String(chip.dataset.kind === selectedKind),
      );
    updateFilter();
    return;
  }
  if (button.dataset.action)
    vscode.postMessage({ action: button.dataset.action });
  else if (button.dataset.open !== undefined)
    vscode.postMessage({ action: "open", index: Number(button.dataset.open) });
  else if (button.dataset.local !== undefined)
    vscode.postMessage({
      action: "local",
      index: Number(button.dataset.local),
    });
});
