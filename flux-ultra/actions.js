// Semantic action types and action creators for the Ultra Dashboard. All
// Supabase I/O, the counts timer, and all localStorage access live here.
//
// WRITE ALLOWLIST (Phases 2-6 — Isaac-click + confirm only, nothing
// else):
//   (a) jobs INSERT via insertJob() — the one shared code path for
//       Retry / Re-run, Dispatch (global + follow-up), AND the
//       Capability Finder approval job (Phase 5), dispatch shape.
//   (b) jobs UPDATE of status to 'cancelled' in cancelJob() — one job id.
// No other inserts/updates/deletes/upserts/RPC anywhere in this page's
// code, and it writes nothing to Bot HQ or Muse Dash. localStorage keys:
// 'ultra-followups-v1' (on-device follow-up links),
// 'ultra-skill-proposals-v1' (Phase 5, on-device skill proposals), and
// 'ultra-mode-v1' (Phase 6, on-device mode choice -- view state only).
// No fetch calls: see the note at the top of ultra.js.
((root) => {
  const Flux = root.Flux;
  const dispatch = (action) => Flux.AppDispatcher.dispatch(action);

  const ActionTypes = Object.freeze({
    SESSION_ESTABLISHED: "session-established",
    SESSION_CLEARED: "session-cleared",
    LOGIN_SUBMITTED: "login-submitted",
    LOGIN_FAILED: "login-failed",
    JOBS_LOADED: "jobs-loaded",
    JOB_RECEIVED: "job-received",
    JOB_UPDATED: "job-updated",
    JOB_DELETED: "job-deleted",
    PRESENCE_LOADED: "presence-loaded",
    PRESENCE_CHANGED: "presence-changed",
    ROOM_ACTIVITY: "room-activity",
    COUNTS_UPDATED: "counts-updated",
    REALTIME_OPENED: "realtime-opened",
    CLOCK_TICKED: "clock-ticked",
    PROPOSALS_LOADED: "proposals-loaded",
    PROPOSAL_ADDED: "proposal-added",
    PROPOSAL_DISMISSED: "proposal-dismissed",
    PROPOSAL_APPROVED: "proposal-approved",
    FOLLOWUPS_LOADED: "followups-loaded",
    FOLLOWUP_LINKED: "followup-linked",
    MODE_SELECTED: "mode-selected",
    RAIL_SELECTED: "rail-selected",
    STATUS_REPORTED: "status-reported",
  });
  const T = ActionTypes;

  let sb = null;
  let channel = null;
  let countsTimer = null;

  function init(client) { sb = client; }

  const reportStatus = (message) => dispatch({ type: T.STATUS_REPORTED, message });

  // ---------- device-local storage (never inside a dispatch) ----------
  // Each change reads the stored value, edits it, writes it back, and then
  // reads it again. The action carries what the device really holds
  // (`stored`), so another tab's entries stay, and a failed write shows
  // as not kept.

  // The jobs table has no parent/link column (schema changes are out of
  // scope), so a follow-up dispatched from this page records its link
  // here, on this device only: new job id -> parent job id.
  const FOLLOWUPS_KEY = "ultra-followups-v1";
  // Capability Finder proposals live on this device only. Dismissing a
  // proposal is a local-only change (no server write).
  const PROPOSALS_KEY = "ultra-skill-proposals-v1";
  const MODE_KEY = "ultra-mode-v1";

  function readFollowups() {
    try { return JSON.parse(localStorage.getItem(FOLLOWUPS_KEY)) || {}; }
    catch { return {}; }
  }
  function readProposals() {
    try {
      const v = JSON.parse(localStorage.getItem(PROPOSALS_KEY));
      return Array.isArray(v) ? v : [];
    } catch { return []; }
  }
  function writeProposals(list) {
    try { localStorage.setItem(PROPOSALS_KEY, JSON.stringify(list)); }
    catch { /* storage unavailable: proposals simply are not kept */ }
  }

  function loadFollowups() {
    dispatch({ type: T.FOLLOWUPS_LOADED, stored: readFollowups() });
  }
  function loadProposals() {
    dispatch({ type: T.PROPOSALS_LOADED, stored: readProposals() });
  }
  function loadDeviceData() {
    loadProposals();
    loadFollowups();
  }

  function linkFollowup(childId, parentId) {
    const m = readFollowups();
    m[childId] = parentId;
    try { localStorage.setItem(FOLLOWUPS_KEY, JSON.stringify(m)); }
    catch { /* storage unavailable: the link simply is not kept */ }
    dispatch({ type: T.FOLLOWUP_LINKED, childId, parentId, stored: readFollowups() });
  }

  function addProposal(proposal) {
    const list = readProposals();
    list.unshift(proposal);
    writeProposals(list);
    dispatch({ type: T.PROPOSAL_ADDED, id: proposal.id, stored: readProposals() });
  }
  function dismissProposal(id) {
    writeProposals(readProposals().filter((x) => x.id !== id));
    dispatch({ type: T.PROPOSAL_DISMISSED, id, stored: readProposals() });
  }
  function markProposalApproved(id) {
    const list = readProposals();
    const prop = list.find((x) => x.id === id);
    if (prop) { prop.state = "install-queued"; writeProposals(list); }
    dispatch({ type: T.PROPOSAL_APPROVED, id, stored: readProposals() });
  }

  // ---------- view state ----------
  const asMode = (mode) => (mode === "ops" ? "ops" : "build");

  function loadMode() {
    let stored = null;
    try { stored = localStorage.getItem(MODE_KEY); }
    catch { /* storage unavailable: use the default */ }
    dispatch({ type: T.MODE_SELECTED, mode: asMode(stored) });
  }
  // Mode is view state only: one device key, no Supabase reads or writes.
  function selectMode(mode) {
    try { localStorage.setItem(MODE_KEY, asMode(mode)); }
    catch { /* storage unavailable: the mode simply is not kept */ }
    dispatch({ type: T.MODE_SELECTED, mode: asMode(mode) });
  }
  // `selection`: { type: "lane", lane } | { type: "machine", id } | null.
  // In memory only, never stored.
  const selectRail = (selection) => dispatch({ type: T.RAIL_SELECTED, selection });

  // ---------- auth ----------
  async function signIn(email, password) {
    dispatch({ type: T.LOGIN_SUBMITTED });
    const { error } = await sb.auth.signInWithPassword({ email, password });
    if (error) dispatch({ type: T.LOGIN_FAILED, message: error.message });
  }

  function signOut() { return sb.auth.signOut(); }

  function watchAuth() {
    sb.auth.onAuthStateChange((_event, session) => { authChanged(session); });
  }

  async function authChanged(session) {
    const uid = session ? session.user.id : null;
    if (uid === Flux.SessionStore.getUserId()) return; // ignore token refreshes
    if (!uid) {
      teardown();
      dispatch({ type: T.SESSION_CLEARED });
      return;
    }
    dispatch({ type: T.SESSION_ESTABLISHED, userId: uid });
    await loadAll();
    subscribe();
    loadDeviceData();
  }

  // ---------- data (reads only) ----------
  const countQuery = (table) => sb.from(table).select("*", { count: "exact", head: true });

  function countsFrom(cm, cj, cp) {
    return {
      messages: cm.error ? null : cm.count,
      jobs: cj.error ? null : cj.count,
      presence: cp.error ? null : cp.count,
    };
  }

  async function loadAll() {
    const [j, p, cm, cj, cp] = await Promise.all([
      sb.from("jobs").select("*").order("created_at", { ascending: false }).limit(200),
      sb.from("presence").select("*"),
      countQuery("messages"),
      countQuery("jobs"),
      countQuery("presence"),
    ]);
    if (j.error) reportStatus("Load jobs failed: " + j.error.message);
    if (p.error) reportStatus("Load presence failed: " + p.error.message);
    const at = new Date();
    dispatch({ type: T.JOBS_LOADED, rows: j.data || [], at });
    dispatch({ type: T.PRESENCE_LOADED, rows: p.data || [], at });
    dispatch({ type: T.COUNTS_UPDATED, counts: countsFrom(cm, cj, cp) });
  }

  async function refresh() {
    await loadAll();
    loadDeviceData();
  }

  async function refreshCounts() {
    const [cm, cj, cp] = await Promise.all([
      countQuery("messages"), countQuery("jobs"), countQuery("presence"),
    ]);
    dispatch({ type: T.COUNTS_UPDATED, counts: countsFrom(cm, cj, cp) });
  }

  // ---------- realtime bridge ----------
  function onJobChange(payload) {
    const at = new Date();
    if (payload.eventType === "DELETE") dispatch({ type: T.JOB_DELETED, id: payload.old.id, at });
    else dispatch({ type: payload.eventType === "UPDATE" ? T.JOB_UPDATED : T.JOB_RECEIVED, row: payload.new, at });
  }

  function onPresenceChange(payload) {
    const at = new Date();
    if (payload.eventType === "DELETE") dispatch({ type: T.PRESENCE_CHANGED, machine: payload.old.machine, row: null, at });
    else dispatch({ type: T.PRESENCE_CHANGED, machine: payload.new.machine, row: payload.new, at });
  }

  function onMessageChange() {
    // Messages feed only the adapter counts; refresh them (debounced, reads only).
    dispatch({ type: T.ROOM_ACTIVITY, at: new Date() });
    if (countsTimer) clearTimeout(countsTimer);
    countsTimer = setTimeout(refreshCounts, 800);
  }

  function subscribe() {
    teardown();
    channel = sb.channel("ultra")
      .on("postgres_changes", { event: "*", schema: "public", table: "jobs" }, onJobChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "presence" }, onPresenceChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, onMessageChange)
      .subscribe();
    dispatch({ type: T.REALTIME_OPENED });
  }

  function teardown() {
    if (channel) { sb.removeChannel(channel); channel = null; }
  }

  // Stuck-job ages and presence freshness decay without events.
  function tick() {
    if (!Flux.SessionStore.isSignedIn()) return;
    dispatch({ type: T.CLOCK_TICKED, proposals: readProposals(), followups: readFollowups() });
  }

  // ---------- Writes: insertJob() + cancelJob() ----------
  // The ONLY Supabase writes of this page live in insertJob() and
  // cancelJob() below. Neither is exported. The exported wrappers
  // dispatchJob() and cancelOneJob() are called only from the confirm
  // dialog's confirm button in ultra.js, reachable only from Isaac's click
  // on a Needs Isaac action button, a proposal's Approve button, or the
  // dispatch form's submit button.

  // The single shared jobs INSERT for Retry / Re-run AND Dispatch.
  // Field shape matches the Chat Room queueJob()'s jobs row. One deliberate
  // difference, forced by the jobs-only allowlist: placeholder_message_id
  // is omitted — the bridge treats a missing placeholder as "insert a
  // fresh result message" (listener.mjs writeMessage fall-through).
  async function insertJob(row) {
    const { error } = await sb.from("jobs").insert(row);
    if (error) throw error;
    return row.id;
  }

  async function cancelJob(job) {
    const { error } = await sb.from("jobs").update({ status: "cancelled" }).eq("id", job.id);
    if (error) throw error;
  }

  // Queue one job. The device-local follow-on runs only after the insert
  // succeeds: `parentId` records a follow-up link, `proposalId` marks a
  // Capability Finder proposal as approved.
  async function dispatchJob(row, { parentId, proposalId } = {}) {
    await insertJob(row);
    if (parentId) linkFollowup(row.id, parentId);
    if (proposalId) markProposalApproved(proposalId);
  }

  const cancelOneJob = (job) => cancelJob(job);

  function routeModeFor(job) {
    // The bridge sets target_machine itself after routing, so a job's
    // machine is carried via route_mode: an explicit target wins,
    // otherwise the job's own route_mode is kept.
    return job.target_machine === "idw-m1-mac" ? "mac"
      : job.target_machine === "idw-2" ? "idw-2"
      : (job.route_mode || "auto");
  }

  function retryJob(job) {
    const p = Flux.PresenceStore.getByLane(job.lane);
    return dispatchJob({
      id: crypto.randomUUID(),
      kind: job.kind || "dispatch",
      lane: job.lane,
      agent: job.agent || (p ? p.name : job.lane),
      prompt: job.prompt,
      classification: job.classification || "auto",
      route_mode: routeModeFor(job),
    });
  }

  Flux.ActionTypes = ActionTypes;
  Flux.Actions = Object.freeze({
    init, signIn, signOut, watchAuth, refresh, tick,
    loadDeviceData, loadProposals, loadFollowups,
    linkFollowup, addProposal, dismissProposal, markProposalApproved,
    loadMode, selectMode, selectRail,
    routeModeFor, retryJob, dispatchJob, cancelOneJob,
  });
})(typeof window !== "undefined" ? window : globalThis);
