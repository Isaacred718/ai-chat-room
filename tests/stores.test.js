// Run: node --test tests/stores.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// Loads the shipped scripts into a new context, as a browser page would.
// Each call gives a fresh dispatcher and fresh store singletons.
function load(extra = {}) {
  const ctx = vm.createContext({ setTimeout, clearTimeout, ...extra });
  for (const file of ["dispatcher.js", "actions.js", "stores.js"]) {
    const full = path.join(__dirname, "..", "flux", file);
    vm.runInContext(fs.readFileSync(full, "utf8"), ctx, { filename: full });
  }
  return ctx.Flux;
}
const row = (id, minute, content = id) => ({ id, content, created_at: `2026-01-01T00:0${minute}:00Z` });
const ids = (rows) => Array.from(rows, (r) => r.id);
function count(store) {
  const c = { n: 0 };
  store.addListener(() => c.n++);
  return c;
}

test("messages: load, receive (append, sorted), update, delete, clear", () => {
  const F = load();
  const { AppDispatcher: d, ActionTypes: T, MessagesStore: s } = F;
  const changes = count(s);

  d.dispatch({ type: T.MESSAGES_LOADED, rows: [row("b", 2)] });
  d.dispatch({ type: T.MESSAGE_RECEIVED, row: row("c", 3) });
  assert.deepEqual(ids(s.getSorted()), ["b", "c"]);
  d.dispatch({ type: T.MESSAGE_RECEIVED, row: row("a", 1) });
  assert.deepEqual(ids(s.getSorted()), ["a", "b", "c"]);
  d.dispatch({ type: T.MESSAGE_UPDATED, row: row("b", 2, "edited") });
  assert.equal(s.getSorted()[1].content, "edited");
  d.dispatch({ type: T.MESSAGE_DELETED, id: "a" });
  assert.deepEqual(ids(s.getSorted()), ["b", "c"]);
  d.dispatch({ type: T.THREAD_CLEARED });
  assert.equal(s.getSorted().length, 0);
  assert.equal(changes.n, 6, "one change event per handled dispatch");

  d.dispatch({ type: T.TAB_SELECTED, tab: "status" });
  assert.equal(changes.n, 6, "no event for an unrelated action");
});

test("messages: getters do not expose the store's collection", () => {
  const F = load();
  F.AppDispatcher.dispatch({ type: F.ActionTypes.MESSAGE_RECEIVED, row: row("a", 1) });
  F.MessagesStore.getSorted().length = 0;
  assert.equal(F.MessagesStore.getSorted().length, 1);
  assert.ok(Object.isFrozen(F.MessagesStore));
});

test("view: defaults, tab-selected, DM, channel and clear transitions", () => {
  const F = load();
  const { Actions: a, ViewStore: v } = F;
  const changes = count(v);
  assert.equal(v.getTab(), "channels");
  assert.equal(v.getDmLane(), undefined);
  assert.equal(v.getActiveChannel(), "general");
  assert.equal(v.isClearArmed(), false);

  a.selectTab("status"); assert.equal(v.getTab(), "status");
  a.openDm("codex"); assert.equal(v.getDmLane(), "codex");
  a.openDmList(); assert.equal(v.getDmLane(), undefined);
  a.selectChannel("dispatch"); assert.equal(v.getActiveChannel(), "dispatch");
  a.openChannelList(); assert.equal(v.getActiveChannel(), null);
  F.AppDispatcher.dispatch({ type: F.ActionTypes.CLEAR_ARMED });
  assert.equal(v.isClearArmed(), true);
  F.AppDispatcher.dispatch({ type: F.ActionTypes.CLEAR_DISARMED });
  assert.equal(v.isClearArmed(), false);
  assert.equal(changes.n, 7);
});

test("jobs, participants and session-cleared", () => {
  const F = load();
  const { AppDispatcher: d, ActionTypes: T, JobsStore: j, ParticipantsStore: p, SessionStore: s } = F;
  d.dispatch({ type: T.SESSION_ESTABLISHED, userId: "u1" });
  d.dispatch({ type: T.JOBS_LOADED, rows: [{ ...row("j1", 1), status: "pending" }] });
  d.dispatch({ type: T.JOB_RECEIVED, row: { ...row("j2", 2), status: "running" } });
  assert.deepEqual(ids(j.getSorted()), ["j2", "j1"]);
  assert.equal(j.getActiveCount(), 2);
  d.dispatch({ type: T.JOB_UPDATED, row: { ...row("j1", 1), status: "done" } });
  assert.equal(j.getActiveCount(), 1);
  d.dispatch({ type: T.JOB_DELETED, id: "j2" });
  assert.equal(j.getById("j2"), null);
  d.dispatch({ type: T.PARTICIPANTS_LOADED, presence: [{ machine: "idw-2", online: true }] });
  d.dispatch({ type: T.PRESENCE_CHANGED, machine: "idw-2", row: { machine: "idw-2", online: false } });
  assert.equal(p.getPresence("idw-2").online, false);
  d.dispatch({ type: T.SESSION_CLEARED });
  assert.equal(s.isSignedIn(), false);
  assert.equal(j.getSorted().length, 0);
  assert.equal(p.getPresence("idw-2"), null);
});

test("dispatcher: no nested dispatch; waitFor works in both registration orders", () => {
  for (const dependentFirst of [true, false]) {
    const d = load().AppDispatcher;
    const order = [];
    let a, b;
    const runA = () => { d.waitFor([b]); order.push("dependent"); };
    const runB = () => order.push("input");
    if (dependentFirst) { a = d.register(runA); b = d.register(runB); }
    else { b = d.register(runB); a = d.register(runA); }
    d.dispatch({ type: "x" });
    assert.deepEqual(order, ["input", "dependent"]);
  }
  const d = load().AppDispatcher;
  d.register(() => d.dispatch({ type: "nested" }));
  assert.throws(() => d.dispatch({ type: "x" }), /middle of a dispatch/);
  assert.equal(d.isDispatching(), false);
});

// A Supabase stand-in for the action creators. `fail` maps "table.op" to an error.
function stubClient(calls, fail = {}) {
  const result = (key) => Promise.resolve({ data: [], error: fail[key] ? { message: fail[key] } : null });
  return {
    from: (table) => ({
      insert: (value) => { calls.push([table, "insert", value]); return result(table + ".insert"); },
      delete: () => ({ gte: (...args) => { calls.push([table, "delete", ...args]); return result(table + ".delete"); } }),
    }),
  };
}

test("clear: arm, then confirm deletes messages only and empties the store", async () => {
  const F = load();
  const calls = [];
  F.Actions.init(stubClient(calls));
  F.AppDispatcher.dispatch({ type: F.ActionTypes.MESSAGE_RECEIVED, row: row("a", 1) });
  F.Actions.armClear();
  assert.equal(F.ViewStore.isClearArmed(), true);
  assert.equal(calls.length, 0);
  await F.Actions.confirmClear();
  assert.equal(F.ViewStore.isClearArmed(), false);
  assert.deepEqual(calls, [["messages", "delete", "created_at", "1970-01-01T00:00:00Z"]]);
  assert.equal(F.MessagesStore.getSorted().length, 0);
});

test("clear: arming expires after 4 s; a failed delete keeps messages", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const F = load({ setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
  F.Actions.init(stubClient([], { "messages.delete": "nope" }));
  F.AppDispatcher.dispatch({ type: F.ActionTypes.MESSAGE_RECEIVED, row: row("a", 1) });
  F.Actions.armClear();
  t.mock.timers.tick(3999);
  assert.equal(F.ViewStore.isClearArmed(), true);
  t.mock.timers.tick(1);
  assert.equal(F.ViewStore.isClearArmed(), false);
  await F.Actions.confirmClear();
  assert.equal(F.MessagesStore.getSorted().length, 1);
  assert.equal(F.ViewStore.getStatusText(), "Clear failed: nope");
});

test("send: room goes to muse; input callback follows the stored user message", async () => {
  let n = 0;
  const F = load({ crypto: { randomUUID: () => "uuid-" + ++n } });
  const calls = [];
  F.Actions.init(stubClient(calls));
  let posted = 0;
  await F.Actions.sendMessage("hi", "room", () => posted++);
  assert.equal(posted, 1);
  assert.deepEqual(calls.map((c) => c[0]), ["messages", "messages", "jobs"]);
  assert.equal(calls[0][2].agent, "room");
  assert.equal(calls[2][2].lane, "muse");

  F.Actions.init(stubClient([], { "messages.insert": "denied" }));
  await F.Actions.sendMessage("hi", "codex", () => posted++);
  assert.equal(posted, 1);
  assert.equal(F.ViewStore.getStatusText(), "Send failed: denied");
});
