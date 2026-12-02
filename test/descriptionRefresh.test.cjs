const { test } = require("node:test");
const assert = require("node:assert/strict");
const { DescriptionRefresh } = require("../src/descriptionRefresh.ts");

function fixture(t, read = async () => {}) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 100000 });
  const calls = [],
    errors = [];
  const refresh = new DescriptionRefresh(
    async () => {
      calls.push(Date.now() - 100000);
      await read();
    },
    (error) => errors.push(error),
  );
  t.after(() => refresh.dispose());
  const advance = async (ms) => {
    t.mock.timers.tick(ms);
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { refresh, calls, errors, advance };
}

test("the default sends one idle check per 30 seconds and shares it with event bursts", async (t) => {
  const { refresh, calls, advance } = fixture(t);
  refresh.request();
  await advance(30000);
  assert.deepEqual(calls, [], "no connection");
  refresh.fullRefreshStarted();
  refresh.request();
  refresh.request();
  await advance(29999);
  assert.deepEqual(calls, []);
  await advance(1);
  await advance(30000);
  await advance(30000);
  assert.deepEqual(calls, [60000, 90000, 120000]);
  refresh.dispose();
  await advance(60000);
  assert.equal(calls.length, 3);
});

test("event-only mode stays idle and coalesces requests until the cooldown expires", async (t) => {
  const { refresh, calls, advance } = fixture(t);
  refresh.configure(0);
  refresh.fullRefreshStarted();
  await advance(90000);
  assert.deepEqual(calls, []);
  refresh.request();
  await advance(0);
  assert.deepEqual(calls, [90000]);
  refresh.request();
  refresh.request();
  await advance(29999);
  assert.equal(calls.length, 1);
  await advance(1);
  await advance(90000);
  assert.deepEqual(calls, [90000, 120000]);
});

test("setting changes reschedule the existing timer and full reads restart the cooldown", async (t) => {
  const { refresh, calls, advance } = fixture(t);
  refresh.fullRefreshStarted();
  await advance(5000);
  refresh.configure(10);
  await advance(5000);
  refresh.configure(0);
  await advance(60000);
  assert.deepEqual(calls, [10000]);
  refresh.configure(5);
  refresh.fullRefreshStarted();
  await advance(4999);
  assert.equal(calls.length, 1);
  await advance(1);
  assert.deepEqual(calls, [10000, 75000]);
});

test("focus and terminal events keep their 30-second cooldown with infrequent polling", async (t) => {
  const { refresh, calls, advance } = fixture(t);
  refresh.configure(300);
  refresh.fullRefreshStarted();
  await advance(10000);
  refresh.request();
  await advance(19999);
  assert.deepEqual(calls, []);
  await advance(1);
  await advance(45000);
  refresh.request();
  await advance(0);
  assert.deepEqual(calls, [30000, 75000]);
  await advance(299999);
  assert.equal(calls.length, 2);
  await advance(1);
  assert.equal(calls.length, 3);
});

test("slow or failed requests cannot overlap or strand future checks", async (t) => {
  let finish;
  const { refresh, calls, errors, advance } = fixture(
    t,
    () =>
      new Promise((resolve, reject) => {
        finish = reject;
      }),
  );
  refresh.fullRefreshStarted();
  await advance(30000);
  refresh.request();
  await advance(60000);
  assert.equal(calls.length, 1);
  finish(new Error("offline"));
  await advance(0);
  assert.equal(errors.length, 1);
  await advance(29999);
  assert.equal(calls.length, 1);
  await advance(1);
  assert.deepEqual(calls, [30000, 120000]);
  refresh.dispose();
  finish(new Error("offline"));
  await advance(60000);
  assert.equal(calls.length, 2);
});
