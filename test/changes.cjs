const assert = require("node:assert/strict");

const descriptions = {
  alternate:
    "Review the fallback response for routes that return an empty result after a temporary upstream timeout. Keep the original request identifier visible to support engineers so they can distinguish delayed responses from missing records. Include the updated diagnostic message in the staging checklist before approving deployment to the second region.",

  first: `Document the initial request routes

Record the default handlers used by the workspace before any local overrides are applied. Keep the sample alongside the route catalog so reviewers can trace the first revision, compare later edits against a known baseline, and follow unchanged entries back to their first recorded source.`,

  second: `Extend timeouts for bulk requests

Increase the response timeout on export and import operations across the affected resources. Keep reads and writes on their schedules, update the sample to reflect the new behavior, and preserve the original ordering so reviewers can inspect each related change in context during release preparation.`,

  shelf: `Review the fallback response

Stage the revised response and its accompanying example for a second reviewer. Keep the working copy available for edits while the shelf records the wording under discussion. Compare both versions against the submitted revision before deciding whether the example is ready to land with the change.`,

  draft: `Clarify the default submission message

Describe the edits and their effect on workspace behavior before submitting the files for review. Keep the explanation in the input when the author dismisses the confirmation, so they can switch between documents, revisit the wording, and submit the same change after checking their work.`,

  offline: `Recover the offline routing edit

Include the configuration change written while the workspace was disconnected from the server. Reconcile the new file, move it into its pending changelist, then verify the submitted contents can be located through history even after the local copy has been removed during a selective sync.`,

  main: `Create the main product stream

Establish the integration point for the product depot. Keep the stream specification available in workspace navigation so developers can inspect its owner, parent relationship, and mapping before switching clients. This baseline records the intended route for approved changes entering the product from active development work.`,

  dev: `Create the product development stream

Allow developers to stage changes before merging them back to the main product line. Inherit the parent mapping so common paths remain visible in both workspaces, and document the relationship in the stream graph for reviewers tracing the origin of an integration during release planning.`,
};

function newChangeSpec(description) {
  return (
    "Change: new\nDescription:\n\t" +
    description.replaceAll("\n", "\n\t") +
    "\n"
  );
}

function assertTestChange(row) {
  assert.match(row.change, /^[1-9]\d{6}$/);
  assert.equal(
    row.desc.trim().split(/\s+/).length,
    50,
    "word count for #" + row.change,
  );
}

module.exports = { descriptions, newChangeSpec, assertTestChange };
