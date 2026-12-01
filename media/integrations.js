"use strict";
const vscode = acquireVsCodeApi();
const generation = Number(document.body.dataset.generation);
const status = document.querySelector("#status");
const firstNew = document.body.dataset.firstNew;
if (firstNew !== undefined)
  document
    .querySelectorAll("tbody tr")
    [Number(firstNew)]?.querySelector("button")
    ?.focus();
document.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  status.textContent = "";
  if (button.id === "older") {
    status.textContent = "Loading older integrations…";
    vscode.postMessage({ action: "older", generation });
  } else if (button.dataset.change !== undefined) {
    vscode.postMessage({
      action: "change",
      index: Number(button.dataset.change),
      generation,
    });
  } else {
    vscode.postMessage({
      action: "compare",
      index: Number(button.dataset.record),
      generation,
    });
  }
});
window.addEventListener("message", ({ data }) => {
  status.textContent = data.error;
});
