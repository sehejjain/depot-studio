(() => {
  const vscode = acquireVsCodeApi();
  const id = (name) => document.getElementById(name);
  const form = id("query");
  const saved = vscode.getState() || {};
  const expanded = new Set(saved.expanded || []);
  let focusChange = saved.focusChange;
  let page;
  const mode = () => form.elements.mode.value;
  const draft = () => ({
    mode: mode(),
    author: id("author").value,
    path: id("path").value,
    number: id("number").value,
  });
  const save = () =>
    vscode.setState({
      draft: draft(),
      filter: id("filter").value,
      expanded: [...expanded],
      focusChange,
      scroll: window.scrollY,
    });

  if (saved.draft) {
    form.elements.mode.value = saved.draft.mode;
    for (const key of ["author", "path", "number"])
      id(key).value = saved.draft[key];
    id("filter").value = saved.filter || "";
  }
  function fields() {
    id("search").hidden = mode() === "shelved" || mode() === "pending";
    id("submittedFields").hidden = mode() !== "submitted";
    id("numberField").hidden = mode() !== "number";
    id("number").required = mode() === "number";
    id("number").pattern = "#?[1-9][0-9]*";
    id("number").disabled = mode() !== "number";
    id("author").disabled = id("path").disabled = mode() !== "submitted";
    id("path").placeholder = id("author").value.trim()
      ? "All visible paths"
      : "Current workspace view";
  }
  fields();
  function search() {
    expanded.clear();
    focusChange = undefined;
    save();
    if (page) {
      page = {
        ...page,
        query: draft(),
        rows: [],
        loading: true,
        error: "",
        more: false,
      };
      render();
    }
    vscode.postMessage({ action: "search", query: draft() });
  }
  form.addEventListener("change", (event) => {
    if (event.target.name !== "mode") return;
    fields();
    save();
    if (mode() === "number") id("number").focus();
    else if (form.reportValidity()) search();
  });
  form.addEventListener("input", () => {
    fields();
    save();
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    search();
  });
  id("more").addEventListener("click", () =>
    vscode.postMessage({ action: "more" }),
  );

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  }
  function row(change) {
    const item = element("li");
    const details = element("details");
    const summary = element("summary");
    const identity = element("span", "#" + change.id, "cl");
    const [heading, ...lines] = change.desc.split(/\r?\n/);
    const subject = heading || "No description";
    summary.append(identity, element("span", subject, "subject"));
    const date =
      Number(change.time) > 0
        ? new Date(Number(change.time) * 1000).toLocaleDateString()
        : "";
    const meta = [change.author, change.client, date]
      .filter(Boolean)
      .join(" · ");
    details.append(summary);
    const body = lines.join("\n").trim();
    if (body) details.append(element("p", body, "description"));
    details.open = expanded.has(change.id);
    details.addEventListener("toggle", () => {
      if (!details.isConnected) return;
      if (details.open) expanded.add(change.id);
      else expanded.delete(change.id);
      save();
    });
    const open = element("button", "Open diff", "diff");
    open.type = "button";
    open.dataset.id = change.id;
    open.setAttribute("aria-label", "Open diff for #" + change.id);
    open.addEventListener("click", () => {
      focusChange = change.id;
      save();
      vscode.postMessage({ action: "open", id: change.id });
    });
    if (change.hasShelf) {
      const unshelve = element("button", "Unshelve selected files…");
      unshelve.type = "button";
      unshelve.setAttribute(
        "aria-label",
        "Unshelve selected files from #" + change.id,
      );
      unshelve.addEventListener("click", () =>
        vscode.postMessage({ action: "unshelve", id: change.id }),
      );
      details.append(unshelve);
    }
    item.append(details, element("span", meta, "metadata"), open);
    return item;
  }
  function render() {
    if (!page) return;
    const query = page.query;
    const scopes = {
      number: "#" + query.number.replace(/^#/, ""),
      submitted: [
        query.author || "",
        query.path || (query.author ? "All visible paths" : page.workspace),
      ]
        .filter(Boolean)
        .join(" · "),
      pending: "My pending · " + page.workspace,
      shelved: "All visible shelves",
    };
    id("scope").textContent =
      (query.mode === "submitted" ? "Submitted · " : "") + scopes[query.mode];
    const searchTerm = id("filter").value.toLocaleLowerCase().trim();
    const matches = page.rows.filter((change) =>
      ["#" + change.id, change.author, change.client, change.desc]
        .join(" ")
        .toLocaleLowerCase()
        .includes(searchTerm),
    );
    id("results").replaceChildren(...matches.map(row));
    id("more").hidden = !page.more;
    id("more").disabled = page.loading;
    id("error").textContent = page.error;
    const count =
      matches.length + (matches.length === 1 ? " changelist" : " changelists");
    id("status").textContent = page.loading
      ? "Searching…"
      : page.error && !page.rows.length
        ? ""
        : !page.rows.length
          ? "No changelists found."
          : searchTerm
            ? matches.length + " of " + page.rows.length + " changelists"
            : count;
  }
  id("filter").addEventListener("input", () => {
    save();
    render();
  });
  let restoreScroll = saved.scroll;
  let restoreFocus = saved.focusChange;
  window.addEventListener("message", (event) => {
    page = event.data;
    render();
    if (!page.loading && restoreScroll) {
      window.scrollTo(0, restoreScroll);
      restoreScroll = 0;
    }
    if (!page.loading && restoreFocus) {
      document
        .querySelector('.diff[data-id="' + CSS.escape(restoreFocus) + '"]')
        ?.focus({ preventScroll: true });
      restoreFocus = undefined;
    }
  });
  window.addEventListener("scroll", save, { passive: true });
  vscode.postMessage({ action: "ready" });
})();
