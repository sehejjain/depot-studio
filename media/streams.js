"use strict";
const vscode = acquireVsCodeApi();
const filter = document.querySelector("#stream-filter");
const nodes = [...document.querySelectorAll(".graph li")];
filter.addEventListener("input", () => {
  const query = filter.value.trim().toLowerCase();
  let count = 0;
  for (const node of nodes.slice().reverse()) {
    const own =
      node.querySelector(":scope > button").textContent +
      " " +
      node.querySelector(":scope > .state").textContent;
    const matches = own.toLowerCase().includes(query);
    if (matches) count++;
    node.hidden = !matches && !node.querySelector("li:not([hidden])");
  }
  document.querySelector("#count").textContent = query
    ? count + " matching streams"
    : "";
});
document.addEventListener("click", (event) => {
  const button = event.target.closest("button[data-open]");
  if (button) vscode.postMessage({ index: Number(button.dataset.open) });
});
