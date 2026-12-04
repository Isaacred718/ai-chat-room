// Semantic action types and action creators. All Supabase I/O, timers,
// and localStorage access live here.
((root) => {
  const Flux = root.Flux;
  const dispatch = (action) => Flux.AppDispatcher.dispatch(action);

  const ActionTypes = Object.freeze({
    SESSION_ESTABLISHED: "session-established",
    SESSION_CLEARED: "session-cleared",
    LOGIN_SUBMITTED: "login-submitted",
    LOGIN_FAILED: "login-failed",
    MESSAGES_LOADED: "messages-loaded",
    MESSAGE_RECEIVED: "message-received",
    MESSAGE_UPDATED: "message-updated",
    MESSAGE_DELETED: "message-deleted",
    JOBS_LOADED: "jobs-loaded",
    JOB_RECEIVED: "job-received",
    JOB_UPDATED: "job-updated",
    JOB_DELETED: "job-deleted",
    PARTICIPANTS_LOADED: "participants-loaded",
    PRESENCE_CHANGED: "presence-changed",
    PRESENCE_AGED: "presence-aged",
    TAB_SELECTED: "tab-selected",
    DM_OPENED: "dm-opened",
    DM_LIST_OPENED: "dm-list-opened",
    CHANNEL_SELECTED: "channel-selected",
    CHANNEL_LIST_OPENED: "channel-list-opened",
    CLEAR_ARMED: "clear-armed",
    CLEAR_DISARMED: "clear-disarmed",
    THREAD_CLEARED: "thread-cleared",
    SEND_STARTED: "send-started",
    ERROR_REPORTED: "error-reported",
    SUMMARIES_SET: "summaries-set",
    BODY_EXPANDED: "body-expanded",
    BODY_COLLAPSED: "body-collapsed",
    APPEARANCE_SET: "appearance-set",
    APPEARANCE_PANEL_SET: "appearance-panel-set",
  });
  const T = ActionTypes;

  let sb = null;
  let channel = null;
  let clearTimer = null;

  function init(client) { sb = client; }

  const reportError = (message) => dispatch({ type: T.ERROR_REPORTED, message });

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
    await loadAll(uid);
  }

  // ---------- initial load + realtime bridge ----------
  async function loadAll(uid) {
    const [m, p, j] = await Promise.all([
      sb.from("messages").select("*").order("created_at", { ascending: true }).limit(500),
      sb.from("presence").select("*"),
      sb.from("jobs").select("*").order("created_at", { ascending: false }).limit(200),
    ]);
    // The user can sign out (or switch) while the load is in flight.
    if (Flux.SessionStore.getUserId() !== uid) return;
    if (m.error) reportError("Load messages failed: " + m.error.message);
    if (p.error) reportError("Load presence failed: " + p.error.message);
    if (j.error) reportError("Load jobs failed: " + j.error.message);
    dispatch({ type: T.JOBS_LOADED, rows: j.data || [] });
    dispatch({ type: T.PARTICIPANTS_LOADED, presence: p.data || [] });
    dispatch({ type: T.MESSAGES_LOADED, rows: m.data || [] });
    subscribe();
  }

  function onMessageChange(payload) {
    if (payload.eventType === "DELETE") dispatch({ type: T.MESSAGE_DELETED, id: payload.old.id });
    else dispatch({ type: payload.eventType === "UPDATE" ? T.MESSAGE_UPDATED : T.MESSAGE_RECEIVED, row: payload.new });
  }

  function onJobChange(payload) {
    if (payload.eventType === "DELETE") dispatch({ type: T.JOB_DELETED, id: payload.old.id });
    else dispatch({ type: payload.eventType === "UPDATE" ? T.JOB_UPDATED : T.JOB_RECEIVED, row: payload.new });
  }

  function onPresenceChange(payload) {
    if (payload.eventType === "DELETE") dispatch({ type: T.PRESENCE_CHANGED, machine: payload.old.machine, row: null });
    else dispatch({ type: T.PRESENCE_CHANGED, machine: payload.new.machine, row: payload.new });
  }

  function subscribe() {
    teardown();
    channel = sb.channel("room")
      .on("postgres_changes", { event: "*", schema: "public", table: "messages" }, onMessageChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "jobs" }, onJobChange)
      .on("postgres_changes", { event: "*", schema: "public", table: "presence" }, onPresenceChange)
      .subscribe();
  }

  function teardown() {
    if (channel) { sb.removeChannel(channel); channel = null; }
  }

  // Presence freshness decays without events.
  function agePresence() {
    if (Flux.SessionStore.isSignedIn()) dispatch({ type: T.PRESENCE_AGED });
  }

  // ---------- navigation ----------
  const selectTab = (tab) => dispatch({ type: T.TAB_SELECTED, tab });
  const openDm = (lane) => dispatch({ type: T.DM_OPENED, lane });
  const openDmList = () => dispatch({ type: T.DM_LIST_OPENED });
  const selectChannel = (channelId) => dispatch({ type: T.CHANNEL_SELECTED, channel: channelId });
  const openChannelList = () => dispatch({ type: T.CHANNEL_LIST_OPENED });

  // ---------- message summaries (device-local view preference) ----------
  // Long bodies render collapsed to a summary with a Show full toggle.
  // The on/off choice is view state, kept on this device only:
  // localStorage key 'room-summaries-v1', default On. No Supabase I/O.
  const SUMMARIES_KEY = "room-summaries-v1";

  function loadSummariesPref() {
    let stored = null;
    try { stored = localStorage.getItem(SUMMARIES_KEY); }
    catch { /* storage unavailable: use the default */ }
    dispatch({ type: T.SUMMARIES_SET, on: stored !== "off" });
  }
  function setSummaries(on) {
    try { localStorage.setItem(SUMMARIES_KEY, on ? "on" : "off"); }
    catch { /* storage unavailable: the choice simply is not kept */ }
    dispatch({ type: T.SUMMARIES_SET, on: !!on });
  }
  const expandBody = (key) => dispatch({ type: T.BODY_EXPANDED, key });
  const collapseBody = (key) => dispatch({ type: T.BODY_COLLAPSED, key });

  // ---------- appearance (device-local view preference) ----------
  // Accent, text size, density, and message tint, in one object. Same
  // on-device pattern as Summaries: localStorage key
  // 'room-appearance-v1', no Supabase I/O. Every field is validated
  // against its value list; an unrecognized value falls back to that
  // field's default, so a garbage save can never break the room. The
  // view mirrors the object onto <html> data attributes and style.css
  // does the rest; an inline script in index.html applies the same
  // values before first paint (keep the lists in sync with it).
  const APPEARANCE_KEY = "room-appearance-v1";
  const APPEARANCE_DEFAULTS = Object.freeze({
    accent: "lime", textSize: "standard", density: "comfortable", tint: "soft",
  });
  const APPEARANCE_VALUES = Object.freeze({
    accent: Object.freeze(["lime", "mint", "amber", "sky"]),
    textSize: Object.freeze(["standard", "large"]),
    density: Object.freeze(["comfortable", "compact"]),
    tint: Object.freeze(["soft", "none"]),
  });

  function sanitizeAppearance(raw) {
    const out = { ...APPEARANCE_DEFAULTS };
    if (raw && typeof raw === "object") {
      for (const k of Object.keys(APPEARANCE_DEFAULTS)) {
        if (APPEARANCE_VALUES[k].includes(raw[k])) out[k] = raw[k];
      }
    }
    return out;
  }

  function loadAppearancePref() {
    let stored = null;
    try { stored = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || "null"); }
    catch { /* storage unavailable or corrupt: use the defaults */ }
    dispatch({ type: T.APPEARANCE_SET, appearance: sanitizeAppearance(stored) });
  }
  function setAppearance(patch) {
    const next = sanitizeAppearance({ ...Flux.ViewStore.getAppearance(), ...patch });
    try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(next)); }
    catch { /* storage unavailable: the choice simply is not kept */ }
    dispatch({ type: T.APPEARANCE_SET, appearance: next });
  }
  function resetAppearance() {
    try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(APPEARANCE_DEFAULTS)); }
    catch { /* storage unavailable: the choice simply is not kept */ }
    dispatch({ type: T.APPEARANCE_SET, appearance: { ...APPEARANCE_DEFAULTS } });
  }
  const setAppearancePanel = (open) => dispatch({ type: T.APPEARANCE_PANEL_SET, open: !!open });

  // ---------- sending ----------
  function machineHint(p) {
    return p.machine === "idw-m1-mac" ? "M1 Mac" : "machine chosen by router";
  }

  async function queueJob({ kind, lane, prompt, classification, route_mode }) {
    const p = Flux.ParticipantsStore.getByLane(lane);
    const placeholderId = crypto.randomUUID();
    const jobId = crypto.randomUUID();
    const ins = await sb.from("messages").insert({
      id: placeholderId, sender: "System", kind: "system", agent: p.name, job_id: jobId,
      content: `Queued for the real ${p.name} @ ${machineHint(p)}…`,
    });
    if (ins.error) throw ins.error;
    const job = await sb.from("jobs").insert({
      id: jobId, kind, lane, agent: p.name, prompt,
      classification: classification || "auto", route_mode: route_mode || "auto",
      placeholder_message_id: placeholderId,
    });
    if (job.error) throw job.error;
  }

  // onPosted runs once the user's message is stored (the view clears its input).
  async function sendMessage(text, target, onPosted) {
    dispatch({ type: T.SEND_STARTED });
    try {
      const um = await sb.from("messages").insert({ sender: "Isaac", kind: "user", content: text, agent: target });
      if (um.error) throw um.error;
      onPosted();
      await queueJob({ kind: "chat", lane: target === "room" ? "muse" : target, prompt: text });
    } catch (err) {
      reportError("Send failed: " + (err.message || err));
    }
  }

  async function sendDispatch({ lane, prompt, classification, route_mode }, onQueued) {
    dispatch({ type: T.SEND_STARTED });
    try {
      await queueJob({ kind: "dispatch", lane, prompt, classification, route_mode });
      onQueued();
    } catch (err) {
      reportError("Dispatch failed: " + (err.message || err));
    }
  }

  // ---------- clear room (two taps; jobs audit is kept) ----------
  function armClear() {
    dispatch({ type: T.CLEAR_ARMED });
    clearTimer = setTimeout(disarmClear, 4000);
  }

  function disarmClear() {
    clearTimeout(clearTimer);
    dispatch({ type: T.CLEAR_DISARMED });
  }

  async function confirmClear() {
    disarmClear();
    const { error } = await sb.from("messages").delete().gte("created_at", "1970-01-01T00:00:00Z");
    if (error) reportError("Clear failed: " + error.message);
    else dispatch({ type: T.THREAD_CLEARED });
  }

  Flux.ActionTypes = ActionTypes;
  Flux.Actions = Object.freeze({
    init, signIn, signOut, watchAuth, agePresence,
    selectTab, openDm, openDmList, selectChannel, openChannelList,
    loadSummariesPref, setSummaries, expandBody, collapseBody,
    loadAppearancePref, setAppearance, resetAppearance, setAppearancePanel,
    sendMessage, sendDispatch, armClear, confirmClear,
  });
})(typeof window !== "undefined" ? window : globalThis);
