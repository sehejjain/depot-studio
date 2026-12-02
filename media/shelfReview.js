"use strict";
const vscode = acquireVsCodeApi();
const status = document.querySelector("#status");
document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  status.textContent = "";
  if (button.dataset.file)
    vscode.postMessage({ action: "diff", depot: button.dataset.file });
  else if (button.dataset.action)
    vscode.postMessage({ action: button.dataset.action });
});
window.addEventListener("message", ({ data }) => {
  status.textContent = data.error;
});
