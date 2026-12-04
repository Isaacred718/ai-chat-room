// Singleton stores. State is private to each closure: it changes only in the
// dispatch handler, and each handled action emits exactly one change event.
((root) => {
  const Flux = root.Flux;
  const T = Flux.ActionTypes;

  // lane = value stored in jobs.lane (null => no live lane)
  const PARTICIPANTS = Object.freeze([
    { lane: "muse", name: "Muse", role: "conductor", machine: "idw-2" },
    { lane: "duet", name: "Claude Duet", role: "Claude Code on M1 Mac", machine: "idw-m1-mac" },
    { lane: "codex", name: "Codex", role: "idw-2 lane", machine: "idw-2" },
    { lane: "opencode", name: "OpenCode", role: "idw-2 lane", machine: "idw-2" },
    { lane: "grok", name: "Grok", role: "idw-2 lane", machine: "idw-2" },
    { lane: "hermes", name: "Hermes", role: "Mac-only lane", machine: "idw-m1-mac" },
    { lane: "meta", name: "Meta AI", role: "Live via meta.ai on M1 Mac", machine: "idw-m1-mac" },
  ].map(Object.freeze));
  const MACHINES = Object.freeze([
    { id: "idw-2", label: "IDW-2" },
    { id: "idw-m1-mac", label: "M1 Mac" },
  ].map(Object.freeze));

  // `handle(action)` returns true when the store handles the action.
  function createStore(handle, getters) {
    const listeners = new Set();
    const dispatchToken = Flux.AppDispatcher.register((action) => {
      if (handle(action)) [...listeners].forEach((fn) => fn());
    });
    return Object.freeze({
      ...getters,
      dispatchToken,
      addListener(fn) {
        listeners.add(fn);
        return { remove: () => listeners.delete(fn) };
      },
    });
  }

  // ---------- session ----------
  let userId = null;
  let loginError = "";
  Flux.SessionStore = createStore((a) => {
    switch (a.type) {
      case T.SESSION_ESTABLISHED: userId = a.userId; return true;
      case T.SESSION_CLEARED: userId = null; return true;
      case T.LOGIN_SUBMITTED: loginError = ""; return true;
      case T.LOGIN_FAILED: loginError = a.message; return true;
      default: return false;
    }
  }, {
    getUserId: () => userId,
    isSignedIn: () => userId !== null,
    getLoginError: () => loginError,
  });

  // ---------- messages ----------
  const messages = new Map(); // id -> row
  Flux.MessagesStore = createStore((a) => {
    switch (a.type) {
      case T.MESSAGES_LOADED:
        messages.clear();
        a.rows.forEach((r) => messages.set(r.id, r));
        return true;
      case T.MESSAGE_RECEIVED:
      case T.MESSAGE_UPDATED: messages.set(a.row.id, a.row); return true;
      case T.MESSAGE_DELETED: messages.delete(a.id); return true;
      case T.THREAD_CLEARED:
      case T.SESSION_CLEARED: messages.clear(); return true;
      default: return false;
    }
  }, {
    getSorted: () => [...messages.values()].sort((a, b) => a.created_at.localeCompare(b.created_at)),
  });

  // ---------- jobs ----------
  const jobs = new Map(); // id -> row
  Flux.JobsStore = createStore((a) => {
    switch (a.type) {
      case T.JOBS_LOADED:
        jobs.clear();
        a.rows.forEach((r) => jobs.set(r.id, r));
        return true;
      case T.JOB_RECEIVED:
      case T.JOB_UPDATED: jobs.set(a.row.id, a.row); return true;
      case T.JOB_DELETED: jobs.delete(a.id); return true;
      case T.SESSION_CLEARED: jobs.clear(); return true;
      default: return false;
    }
  }, {
    getById: (id) => jobs.get(id) || null,
    getSorted: () => [...jobs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)),
    getActiveCount: () => [...jobs.values()].filter((j) => j.status === "pending" || j.status === "running").length,
  });

  // ---------- participants + machine presence ----------
  const presence = new Map(); // machine -> row
  Flux.ParticipantsStore = createStore((a) => {
    switch (a.type) {
      case T.PARTICIPANTS_LOADED:
        presence.clear();
        a.presence.forEach((r) => presence.set(r.machine, r));
        return true;
      case T.PRESENCE_CHANGED:
        if (a.row) presence.set(a.machine, a.row);
        else presence.delete(a.machine);
        return true;
      case T.PRESENCE_AGED: return true; // no data change; freshness is time-based
      case T.SESSION_CLEARED: presence.clear(); return true;
      default: return false;
    }
  }, {
    getAll: () => PARTICIPANTS,
    getMachines: () => MACHINES,
    getByLane: (lane) => PARTICIPANTS.find((p) => p.lane === lane),
    getPresence: (machine) => presence.get(machine) || null,
  });

  // ---------- view state ----------
  let tab = "channels";          // 'status' | 'dms' | 'channels'
  let dmLane = undefined;        // undefined = DM list; otherwise a lane string or 'meta'
  let activeChannel = "general"; // null = channel list; 'general' | 'dispatch'
  let clearArmed = false;
  let statusText = "";
  let summariesOn = true; // device preference; SUMMARIES_SET loads it at startup
  let appearance = { accent: "lime", textSize: "standard", density: "comfortable", tint: "soft" }; // device preference; APPEARANCE_SET loads it at startup
  let appearancePanelOpen = false;
  const expandedBodies = new Set(); // "msg:<id>" / "job:<id>" keys shown in full
  let bodyStamp = 0; // bumps on any summary/expansion change so panes repaint
  Flux.ViewStore = createStore((a) => {
    switch (a.type) {
      case T.TAB_SELECTED: tab = a.tab; return true;
      case T.DM_OPENED: dmLane = a.lane; return true;
      case T.DM_LIST_OPENED: dmLane = undefined; return true;
      case T.CHANNEL_SELECTED: activeChannel = a.channel; return true;
      case T.CHANNEL_LIST_OPENED: activeChannel = null; return true;
      case T.CLEAR_ARMED: clearArmed = true; return true;
      case T.CLEAR_DISARMED: clearArmed = false; return true;
      case T.SEND_STARTED: statusText = ""; return true;
      case T.ERROR_REPORTED: statusText = a.message; return true;
      case T.SUMMARIES_SET: summariesOn = !!a.on; bodyStamp++; return true;
      case T.BODY_EXPANDED: expandedBodies.add(a.key); bodyStamp++; return true;
      case T.BODY_COLLAPSED: expandedBodies.delete(a.key); bodyStamp++; return true;
      case T.APPEARANCE_SET: appearance = { ...a.appearance }; return true;
      case T.APPEARANCE_PANEL_SET: appearancePanelOpen = !!a.open; return true;
      case T.THREAD_CLEARED:
      case T.SESSION_CLEARED: expandedBodies.clear(); bodyStamp++; return true;
      default: return false;
    }
  }, {
    getTab: () => tab,
    getDmLane: () => dmLane,
    getActiveChannel: () => activeChannel,
    isClearArmed: () => clearArmed,
    getStatusText: () => statusText,
    areSummariesOn: () => summariesOn,
    isBodyExpanded: (key) => expandedBodies.has(key),
    getBodyStamp: () => bodyStamp,
    getAppearance: () => ({ ...appearance }),
    isAppearancePanelOpen: () => appearancePanelOpen,
  });
})(typeof window !== "undefined" ? window : globalThis);
