// Singleton stores for the Ultra Dashboard. State is private to each closure:
// it changes only in the dispatch handler, and each handled action emits
// exactly one change event. No I/O and no localStorage here.
((root) => {
  const Flux = root.Flux;
  const T = Flux.ActionTypes;

  // Same roster, machines, and freshness window as the Chat Room.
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
  const PRESENCE_FRESH_MS = 3 * 60 * 1000;
  const STUCK_MS = 15 * 60 * 1000;

  const COLUMNS = Object.freeze([
    { key: "queued", label: "Queued", statuses: ["pending"] },
    { key: "running", label: "Running", statuses: ["running"] },
    { key: "done", label: "Done", statuses: ["done"] },
    { key: "failed", label: "Failed", statuses: ["failed", "cancelled"] },
  ]);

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

  // ---------- session: sign-in plus the state of its Supabase connection ----------
  let userId = null;
  let loginError = "";
  let live = false;          // the realtime channel is open
  let lastUpdatedAt = null;  // Date of the last load or realtime event
  let counts = null;         // null until the first read; then { messages, jobs, presence }
  Flux.SessionStore = createStore((a) => {
    switch (a.type) {
      case T.SESSION_ESTABLISHED: userId = a.userId; return true;
      case T.SESSION_CLEARED: userId = null; live = false; return true;
      case T.LOGIN_SUBMITTED: loginError = ""; return true;
      case T.LOGIN_FAILED: loginError = a.message; return true;
      case T.REALTIME_OPENED: live = true; return true;
      case T.COUNTS_UPDATED: counts = Object.freeze({ ...a.counts }); return true;
      case T.JOBS_LOADED:
      case T.JOB_RECEIVED:
      case T.JOB_UPDATED:
      case T.JOB_DELETED:
      case T.PRESENCE_LOADED:
      case T.PRESENCE_CHANGED:
      case T.ROOM_ACTIVITY: lastUpdatedAt = a.at; return true;
      default: return false;
    }
  }, {
    getUserId: () => userId,
    isSignedIn: () => userId !== null,
    getLoginError: () => loginError,
    isLive: () => live,
    getLastUpdatedAt: () => lastUpdatedAt,
    getCounts: () => counts,
  });

  // ---------- jobs ----------
  // Rows stay after session-cleared, as before the refactor. The next
  // load replaces them.
  const jobs = new Map(); // id -> row
  const sortedJobs = () => [...jobs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at));

  function machineFor(job) {
    if (job.target_machine) return job.target_machine;
    if (job.route_mode === "mac") return "idw-m1-mac";
    if (job.route_mode === "idw-2") return "idw-2";
    const p = PARTICIPANTS.find((x) => x.lane === job.lane);
    return p ? p.machine : "router decides";
  }

  // Needs Isaac: failed jobs and stuck (long-running) jobs, newest first.
  function needsItems(now = Date.now()) {
    const items = [];
    for (const job of sortedJobs()) {
      if (job.status === "failed") {
        items.push({ job, kind: "failed" });
      } else if (job.status === "running") {
        const since = job.claimed_at || job.created_at;
        if (since && now - new Date(since).getTime() > STUCK_MS) {
          const mins = Math.floor((now - new Date(since).getTime()) / 60000);
          items.push({ job, kind: "stuck", since, mins });
        }
      }
    }
    return items;
  }

  Flux.JobsStore = createStore((a) => {
    switch (a.type) {
      case T.JOBS_LOADED:
        jobs.clear();
        a.rows.forEach((r) => jobs.set(r.id, r));
        return true;
      case T.JOB_RECEIVED:
      case T.JOB_UPDATED: jobs.set(a.row.id, a.row); return true;
      case T.JOB_DELETED: jobs.delete(a.id); return true;
      case T.CLOCK_TICKED: return true; // no data change; stuck ages are time-based
      default: return false;
    }
  }, {
    getById: (id) => jobs.get(id) || null,
    getSorted: sortedJobs,
    getNeeds: needsItems,
    getBoardColumns: () => {
      const all = sortedJobs();
      return COLUMNS.map((c) => ({ key: c.key, label: c.label, rows: all.filter((j) => c.statuses.includes(j.status)) }));
    },
    getMachineFor: machineFor,
    getByLane: (lane) => sortedJobs().filter((j) => j.lane === lane),
    getByMachine: (id) => sortedJobs().filter((j) => machineFor(j) === id),
  });

  // ---------- roster + machine presence ----------
  const presence = new Map(); // machine -> row
  Flux.PresenceStore = createStore((a) => {
    switch (a.type) {
      case T.PRESENCE_LOADED:
        presence.clear();
        a.rows.forEach((r) => presence.set(r.machine, r));
        return true;
      case T.PRESENCE_CHANGED:
        if (a.row) presence.set(a.machine, a.row);
        else presence.delete(a.machine);
        return true;
      case T.CLOCK_TICKED: return true; // no data change; freshness is time-based
      default: return false;
    }
  }, {
    getParticipants: () => PARTICIPANTS,
    getMachines: () => MACHINES,
    getByLane: (lane) => PARTICIPANTS.find((p) => p.lane === lane),
    get: (machine) => presence.get(machine) || null,
    isOnline: (machine, now = Date.now()) => {
      const p = presence.get(machine);
      return !!(p && p.online && p.checked_at && now - new Date(p.checked_at).getTime() < PRESENCE_FRESH_MS);
    },
  });

  // ---------- skill proposals (a mirror of the device-local list) ----------
  // `stored` is the list the action creator read back from the device.
  let proposals = [];
  Flux.ProposalsStore = createStore((a) => {
    switch (a.type) {
      case T.PROPOSALS_LOADED:
      case T.PROPOSAL_ADDED:
      case T.PROPOSAL_DISMISSED:
      case T.PROPOSAL_APPROVED: proposals = a.stored; return true;
      case T.CLOCK_TICKED: proposals = a.proposals; return true;
      default: return false;
    }
  }, {
    getAll: () => proposals.map((p) => ({ ...p })),
  });

  // ---------- follow-up links (a mirror of the device-local map) ----------
  let followups = {}; // child job id -> parent job id
  Flux.FollowupsStore = createStore((a) => {
    switch (a.type) {
      case T.FOLLOWUPS_LOADED:
      case T.FOLLOWUP_LINKED: followups = a.stored; return true;
      case T.CLOCK_TICKED: followups = a.followups; return true;
      default: return false;
    }
  }, {
    getParentOf: (id) => followups[id] || null,
    getChildrenOf: (id) => Object.keys(followups).filter((k) => followups[k] === id),
  });

  // ---------- view state ----------
  let mode = "build";
  let railSelection = null; // { type: "lane", lane } | { type: "machine", id } — in memory only
  let statusText = "";
  Flux.ViewStore = createStore((a) => {
    switch (a.type) {
      case T.MODE_SELECTED: mode = a.mode; return true;
      // A new object per selection, so the view repaints on a repeat click.
      case T.RAIL_SELECTED: railSelection = a.selection ? Object.freeze({ ...a.selection }) : null; return true;
      case T.SESSION_CLEARED: railSelection = null; return true;
      case T.STATUS_REPORTED: statusText = a.message; return true;
      default: return false;
    }
  }, {
    getMode: () => mode,
    getRailSelection: () => railSelection,
    getStatusText: () => statusText,
  });
})(typeof window !== "undefined" ? window : globalThis);
