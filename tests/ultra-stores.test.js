// Run: node --test tests/ultra-stores.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

// A localStorage stand-in. `broken` makes every write throw.
function memoryStorage() {
  const data = new Map();
  return {
    data,
    broken: false,
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) {
      if (this.broken) throw new Error("quota");
      data.set(key, String(value));
    },
  };
}

// Loads the shipped scripts into a new context, as the page would.
// Each call gives a fresh dispatcher and fresh store singletons.
function load(extra = {}) {
  const localStorage = memoryStorage();
  let n = 0;
  const ctx = vm.createContext({
    setTimeout, clearTimeout, localStorage,
    crypto: { randomUUID: () => "uuid-" + ++n },
    ...extra,
  });
  for (const file of ["dispatcher.js", "actions.js", "stores.js"]) {
    const full = path.join(__dirname, "..", "flux-ultra", file);
    vm.runInContext(fs.readFileSync(full, "utf8"), ctx, { filename: full });
  }
  return { ...ctx.Flux, localStorage };
}

// Values from the vm context have other prototypes; compare plain copies.
const plain = (v) => JSON.parse(JSON.stringify(v));
const ids = (rows) => Array.from(rows, (r) => r.id);
const ago = (minutes) => new Date(Date.now() - minutes * 60000).toISOString();
const job = (id, status, minutes, extra = {}) => ({ id, status, lane: "codex", created_at: ago(minutes), ...extra });
const STORES = ["SessionStore", "JobsStore", "PresenceStore", "ProposalsStore", "FollowupsStore", "ViewStore"];
function countChanges(F) {
  const c = {};
  STORES.forEach((name) => { c[name] = 0; F[name].addListener(() => c[name]++); });
  return c;
}
const column = (F, key) => ids(F.JobsStore.getBoardColumns().find((c) => c.key === key).rows);

// A Supabase stand-in. Records every write-capable call in `writes`.
function stubClient(fail = {}) {
  const writes = [];
  const channels = [];
  const removed = [];
  const handlers = {};
  const result = (key) => ({ data: [], count: 7, error: fail[key] ? { message: fail[key] } : null });
  const query = (table, key) => {
    const q = {
      order: () => q,
      limit: () => q,
      eq: (...args) => { writes.at(-1).push(args); return q; },
      then: (ok, bad) => Promise.resolve(result(table + "." + key)).then(ok, bad),
    };
    return q;
  };
  const write = (table, op) => (value) => { writes.push([table, op, value]); return query(table, op); };
  const client = {
    from: (table) => ({
      select: () => query(table, "select"),
      insert: write(table, "insert"),
      update: write(table, "update"),
      delete: write(table, "delete"),
      upsert: write(table, "upsert"),
    }),
    rpc: write("-", "rpc"),
    channel: (name) => {
      channels.push(name);
      const ch = {
        on: (_kind, filter, fn) => { handlers[filter.table] = fn; return ch; },
        subscribe: () => ch,
      };
      return ch;
    },
    removeChannel: (ch) => removed.push(ch),
    auth: {
      onAuthStateChange: (fn) => { client.emitAuth = fn; },
      signInWithPassword: async () => ({ error: fail.signIn ? { message: fail.signIn } : null }),
      signOut: async () => {},
    },
  };
  return { client, writes, channels, removed, handlers };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("jobs: loaded, received, updated and deleted change the getters", () => {
  const F = load();
  const { AppDispatcher: d, ActionTypes: T, JobsStore: s } = F;
  const changes = countChanges(F);
  d.dispatch({ type: T.JOBS_LOADED, rows: [job("a", "pending", 3)], at: new Date() });
  assert.deepEqual(ids(s.getSorted()), ["a"]);
  d.dispatch({ type: T.JOB_RECEIVED, row: job("b", "running", 1), at: new Date() });
  assert.deepEqual(ids(s.getSorted()), ["b", "a"]);
  assert.deepEqual(column(F, "queued"), ["a"]);
  assert.deepEqual(column(F, "running"), ["b"]);
  d.dispatch({ type: T.JOB_UPDATED, row: job("a", "done", 3), at: new Date() });
  assert.deepEqual(column(F, "queued"), []);
  assert.deepEqual(column(F, "done"), ["a"]);
  d.dispatch({ type: T.JOB_DELETED, id: "b", at: new Date() });
  assert.equal(s.getById("b"), null);
  assert.equal(changes.JobsStore, 4, "one change event per handled dispatch");
  assert.equal(changes.ViewStore, 0);
  assert.equal(changes.ProposalsStore, 0);

  s.getSorted().length = 0;
  assert.equal(s.getSorted().length, 1, "getters do not expose the collection");
  STORES.forEach((name) => assert.ok(Object.isFrozen(F[name]), name));
});

test("needs: a failed job and a stale running job appear; others do not", () => {
  const F = load();
  F.AppDispatcher.dispatch({
    type: F.ActionTypes.JOBS_LOADED, at: new Date(),
    rows: [
      job("failed", "failed", 1),
      job("stale", "running", 60, { claimed_at: ago(20) }),
      job("stale-unclaimed", "running", 30),
      job("fresh", "running", 60, { claimed_at: ago(5) }),
      job("done", "done", 90),
      job("cancelled", "cancelled", 90),
    ],
  });
  const needs = F.JobsStore.getNeeds();
  assert.deepEqual(Array.from(needs, (x) => x.job.id + ":" + x.kind),
    ["failed:failed", "stale-unclaimed:stuck", "stale:stuck"]);
  assert.equal(needs[2].mins, 20);
  assert.deepEqual(column(F, "failed"), ["failed", "cancelled"]);
  // The clock alone makes a fresh job stuck.
  assert.ok(F.JobsStore.getNeeds(Date.now() + 11 * 60000).some((x) => x.job.id === "fresh"));
});

test("fleet: freshness, machine routing, and presence changes", () => {
  const F = load();
  const { AppDispatcher: d, ActionTypes: T, PresenceStore: p, JobsStore: j } = F;
  d.dispatch({ type: T.PRESENCE_LOADED, at: new Date(), rows: [
    { machine: "idw-2", online: true, checked_at: ago(1) },
    { machine: "idw-m1-mac", online: true, checked_at: ago(4) },
  ] });
  assert.equal(p.isOnline("idw-2"), true);
  assert.equal(p.isOnline("idw-m1-mac"), false);
  d.dispatch({ type: T.PRESENCE_CHANGED, machine: "idw-2", row: null, at: new Date() });
  assert.equal(p.get("idw-2"), null);
  assert.equal(p.isOnline("idw-2"), false);
  assert.equal(j.getMachineFor({ target_machine: "x" }), "x");
  assert.equal(j.getMachineFor({ route_mode: "mac" }), "idw-m1-mac");
  assert.equal(j.getMachineFor({ lane: "hermes" }), "idw-m1-mac");
  assert.equal(j.getMachineFor({ lane: "none" }), "router decides");
});

test("mode-selected changes ViewStore only, and writes only its key", () => {
  const F = load();
  const sb = stubClient();
  F.Actions.init(sb.client);
  const changes = countChanges(F);
  F.Actions.selectMode("ops");
  assert.equal(F.ViewStore.getMode(), "ops");
  assert.deepEqual(changes, {
    SessionStore: 0, JobsStore: 0, PresenceStore: 0, ProposalsStore: 0, FollowupsStore: 0, ViewStore: 1,
  });
  assert.deepEqual([...F.localStorage.data], [["ultra-mode-v1", "ops"]]);
  F.Actions.loadMode();
  assert.equal(F.ViewStore.getMode(), "ops");
  F.Actions.selectMode("anything else");
  assert.equal(F.ViewStore.getMode(), "build");
  assert.deepEqual(sb.writes, []);
});

test("rail: each selection is a new value; session-cleared drops it", () => {
  const F = load();
  const sel = { type: "lane", lane: "codex" };
  F.Actions.selectRail(sel);
  const first = F.ViewStore.getRailSelection();
  assert.deepEqual(plain(first), sel);
  F.Actions.selectRail(sel);
  assert.notEqual(F.ViewStore.getRailSelection(), first);
  F.AppDispatcher.dispatch({ type: F.ActionTypes.SESSION_CLEARED });
  assert.equal(F.ViewStore.getRailSelection(), null);
  assert.equal(F.localStorage.data.size, 0, "the rail is never stored");
});

const proposal = (id) => ({ id, name: id, sourceId: "o/r@" + id, state: "proposed" });

test("proposals: proposal-added then proposal-dismissed round-trips the store", () => {
  const F = load();
  const sb = stubClient();
  F.Actions.init(sb.client);
  const seen = [];
  F.AppDispatcher.register((a) => seen.push(a.type));
  const changes = countChanges(F);

  F.Actions.addProposal(proposal("p1"));
  F.Actions.addProposal(proposal("p2"));
  assert.deepEqual(ids(F.ProposalsStore.getAll()), ["p2", "p1"]);
  assert.deepEqual(plain(F.ProposalsStore.getAll()),
    JSON.parse(F.localStorage.data.get("ultra-skill-proposals-v1")));
  F.Actions.dismissProposal("p2");
  F.Actions.dismissProposal("p1");
  assert.deepEqual(plain(F.ProposalsStore.getAll()), []);
  assert.equal(F.localStorage.data.get("ultra-skill-proposals-v1"), "[]");
  assert.deepEqual(seen, ["proposal-added", "proposal-added", "proposal-dismissed", "proposal-dismissed"]);
  assert.equal(changes.ProposalsStore, 4);
  assert.deepEqual(sb.writes, [], "add and dismiss are device-local");
});

test("device data: another tab's entries survive; a failed write is not kept", () => {
  const F = load();
  const KEY = "ultra-skill-proposals-v1";
  F.Actions.addProposal(proposal("mine"));
  F.localStorage.setItem(KEY, JSON.stringify([proposal("other"), proposal("mine")]));
  F.Actions.addProposal(proposal("new"));
  assert.deepEqual(ids(F.ProposalsStore.getAll()), ["new", "other", "mine"]);

  F.localStorage.broken = true;
  F.Actions.addProposal(proposal("lost"));
  F.Actions.linkFollowup("c", "p");
  assert.deepEqual(ids(F.ProposalsStore.getAll()), ["new", "other", "mine"]);
  assert.equal(F.FollowupsStore.getParentOf("c"), null);

  F.localStorage.data.set(KEY, "not json");
  F.Actions.loadDeviceData();
  assert.deepEqual(plain(F.ProposalsStore.getAll()), []);
});

test("writes: retry and dispatch use one jobs insert; follow-up and approval follow it", async () => {
  const F = load();
  const sb = stubClient();
  F.Actions.init(sb.client);

  await F.Actions.retryJob({ id: "old", lane: "hermes", prompt: "go", target_machine: "idw-m1-mac" });
  assert.deepEqual(plain(sb.writes), [["jobs", "insert", {
    id: "uuid-1", kind: "dispatch", lane: "hermes", agent: "Hermes", prompt: "go",
    classification: "auto", route_mode: "mac",
  }]]);

  await F.Actions.dispatchJob({ id: "child" }, { parentId: "old" });
  assert.equal(F.FollowupsStore.getParentOf("child"), "old");
  assert.deepEqual(Array.from(F.FollowupsStore.getChildrenOf("old")), ["child"]);
  assert.equal(F.localStorage.data.get("ultra-followups-v1"), '{"child":"old"}');

  F.Actions.addProposal(proposal("p1"));
  await F.Actions.dispatchJob({ id: "install" }, { proposalId: "p1" });
  assert.equal(F.ProposalsStore.getAll()[0].state, "install-queued");
  assert.deepEqual(sb.writes.map((w) => w[0] + "." + w[1]), ["jobs.insert", "jobs.insert", "jobs.insert"]);
});

test("writes: a failed insert links nothing and approves nothing", async () => {
  const F = load();
  F.Actions.init(stubClient({ "jobs.insert": "denied" }).client);
  F.Actions.addProposal(proposal("p1"));
  await assert.rejects(F.Actions.dispatchJob({ id: "c" }, { parentId: "p", proposalId: "p1" }),
    (err) => err.message === "denied");
  assert.equal(F.FollowupsStore.getParentOf("c"), null);
  assert.equal(F.ProposalsStore.getAll()[0].state, "proposed");
});

test("writes: cancel sets status cancelled for exactly one job id", async () => {
  const F = load();
  const sb = stubClient();
  F.Actions.init(sb.client);
  await F.Actions.cancelOneJob({ id: "j1" });
  assert.deepEqual(plain(sb.writes), [["jobs", "update", { status: "cancelled" }, ["id", "j1"]]]);

  F.Actions.init(stubClient({ "jobs.update": "nope" }).client);
  await assert.rejects(F.Actions.cancelOneJob({ id: "j1" }), (err) => err.message === "nope");
});

test("exports: the raw write functions are private", () => {
  const { Actions } = load();
  assert.equal(Actions.insertJob, undefined);
  assert.equal(Actions.cancelJob, undefined);
});

test("session: sign in, load, subscribe, realtime, tick and sign out make no writes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const F = load({ setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout });
  const sb = stubClient({ "presence.select": "nope" });
  F.Actions.init(sb.client);
  F.Actions.tick();
  F.Actions.watchAuth();

  sb.client.emitAuth("SIGNED_IN", { user: { id: "u1" } });
  await settle();
  sb.client.emitAuth("TOKEN_REFRESHED", { user: { id: "u1" } });
  await settle();
  assert.deepEqual(sb.channels, ["ultra"]);
  assert.equal(F.SessionStore.isLive(), true);
  assert.equal(F.ViewStore.getStatusText(), "Load presence failed: nope");
  assert.equal(F.SessionStore.getCounts().jobs, 7);

  sb.handlers.jobs({ eventType: "INSERT", new: job("r", "failed", 1) });
  assert.equal(F.JobsStore.getNeeds().length, 1);
  sb.handlers.presence({ eventType: "UPDATE", new: { machine: "idw-2", online: true, checked_at: ago(0) } });
  assert.equal(F.PresenceStore.isOnline("idw-2"), true);

  const before = F.SessionStore.getCounts();
  sb.handlers.messages({});
  t.mock.timers.tick(799);
  await settle();
  assert.equal(F.SessionStore.getCounts(), before);
  t.mock.timers.tick(1);
  await settle();
  assert.notEqual(F.SessionStore.getCounts(), before);

  F.Actions.tick();
  await F.Actions.refresh();
  sb.client.emitAuth("SIGNED_OUT", null);
  await settle();
  assert.equal(F.SessionStore.isSignedIn(), false);
  assert.equal(F.SessionStore.isLive(), false);
  assert.equal(sb.removed.length, 1);
  assert.deepEqual(sb.writes, []);
});

test("login: a failure is reported and the next submit clears it", async () => {
  const F = load();
  F.Actions.init(stubClient({ signIn: "bad password" }).client);
  await F.Actions.signIn("a", "b");
  assert.equal(F.SessionStore.getLoginError(), "bad password");
  F.Actions.init(stubClient().client);
  await F.Actions.signIn("a", "b");
  assert.equal(F.SessionStore.getLoginError(), "");
});
