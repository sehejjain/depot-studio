const assert = require("node:assert/strict");
const { descriptions } = require("./changes.cjs");

function deferred() {
  let resolve;
  const promise = new Promise((done) => (resolve = done));
  return { promise, resolve };
}

exports.testShelfDescriptionRace = async function (api, cwd) {
  for (const pageStartsFirst of [true, false]) {
    for (const pageFinishesFirst of [true, false]) {
      const respond = deferred();
      const pending = deferred();
      const row = {
        change: "1837463",
        user: "author",
        client: api.session.info.clientName,
        desc: descriptions.shelf,
      };
      const session = {
        cwd,
        info: api.session.info,
        connectionId: 1,
        query: async () => [row],
        output: api.session.output,
      };
      const view = new api.changes.constructor(session, "changes");
      try {
        const [shelved] = await view.getChildren();
        await view.getChildren(shelved);
        view.more("shelved|");
        session.query = () => respond.promise;
        const list = () => view.getChildren(shelved);
        const poll = () => view.updatePendingDescriptions(1, pending.promise);
        let shelfPage, update;
        if (pageStartsFirst) {
          shelfPage = list();
          update = poll();
        } else {
          update = poll();
          shelfPage = list();
        }
        const finishPage = async () => {
          respond.resolve([row]);
          await shelfPage;
        };
        const finishPoll = async () => {
          pending.resolve([{ ...row, desc: descriptions.draft }]);
          await update;
        };
        if (pageFinishesFirst) {
          await finishPage();
          await finishPoll();
        } else {
          await finishPoll();
          await finishPage();
        }
        const [shelf] = await shelfPage;
        assert.equal(
          shelf.tooltip,
          pageStartsFirst ? descriptions.draft : row.desc,
          "The later read supplies the full description in either completion order",
        );
      } finally {
        view.event.dispose();
      }
    }
  }
};
