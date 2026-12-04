// AI Chat Room frontend: the view layer. No build step. Data protection is Supabase Auth + RLS.
// Slack-style shell: Status tab, Direct Messages tab, Channels tab (#general + #dispatch).
// Views read stores and dispatch actions (flux/actions.js). They never write store state.
(() => {
  const cfg = window.CHAT_CONFIG || {};
  const $ = (id) => document.getElementById(id);

  const PRESENCE_FRESH_MS = 3 * 60 * 1000;

  // Per-participant colors: avatar, name, and message tint all key off these.
  const AGENT_COLORS = {
    "Isaac": "#8cf23a", "Muse": "#b388ff", "Claude Duet": "#ff9e64",
    "Codex": "#f778ba", "OpenCode": "#2dd4bf", "Grok": "#d7dae0",
    "Hermes": "#ffd166", "Meta AI": "#4da3ff", "System": "#8a978c",
  };
  function colorFor(name) { return AGENT_COLORS[name] || "#8a978c"; }
  function initialsOf(name) {
    return (name || "?").split(/\s+/).slice(0, 2).map((w) => w[0]).join("").toUpperCase();
  }
  function makeAvatar(who) {
    const a = document.createElement("span");
    a.className = "avatar"; a.textContent = initialsOf(who);
    return a;
  }
  // Safe rich text: builds DOM from text nodes only (agent output is never
  // parsed as HTML), adding **bold**, *italic*, `code`, bullets, and headers.
  function appendInline(parent, text) {
    const re = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)/g;
    let last = 0; let m;
    while ((m = re.exec(text)) !== null) {
      if (m.index > last) parent.append(document.createTextNode(text.slice(last, m.index)));
      const tok = m[0];
      if (tok.startsWith("**")) { const n = document.createElement("strong"); n.textContent = tok.slice(2, -2); parent.append(n); }
      else if (tok.startsWith("`")) { const n = document.createElement("code"); n.textContent = tok.slice(1, -1); parent.append(n); }
      else { const n = document.createElement("em"); n.textContent = tok.slice(1, -1); parent.append(n); }
      last = m.index + tok.length;
    }
    if (last < text.length) parent.append(document.createTextNode(text.slice(last)));
  }
  function renderRich(el, text) {
    let list = null;
    let quote = null;
    let code = null; // raw lines collected inside a ``` fence
    const flushCode = () => {
      if (!code) return;
      const block = document.createElement("div");
      block.className = "rich-code";
      block.textContent = code.join("\n"); // one text node: never parsed
      el.append(block);
      code = null;
    };
    for (const raw of String(text || "").split("\n")) {
      const line = raw.replace(/\s+$/, "");
      if (code) {
        if (/^```/.test(line.trim())) flushCode();
        else code.push(raw); // verbatim: indentation is content in code
        continue;
      }
      if (/^```/.test(line.trim())) { list = null; quote = null; code = []; continue; }
      const bullet = line.match(/^\s*(?:[-•*]|\d+[.)])\s+(.*)$/);
      if (bullet) {
        quote = null;
        if (!list) { list = document.createElement("div"); list.className = "rich-list"; el.append(list); }
        const item = document.createElement("div"); item.className = "rich-item";
        const mark = document.createElement("span"); mark.className = "rich-mark";
        const t = line.trimStart();
        mark.textContent = /^\d/.test(t) ? t.split(/\s/)[0] : "•";
        const span = document.createElement("span");
        appendInline(span, bullet[1]);
        item.append(mark, span); list.append(item);
        continue;
      }
      list = null;
      const quoted = line.match(/^\s*>\s?(.*)$/);
      if (quoted) {
        if (!quote) { quote = document.createElement("div"); quote.className = "rich-quote"; el.append(quote); }
        const p = document.createElement("div"); p.className = "rich-line";
        appendInline(p, quoted[1]);
        quote.append(p);
        continue;
      }
      quote = null;
      if (!line.trim()) { const gap = document.createElement("div"); gap.className = "rich-gap"; el.append(gap); continue; }
      const p = document.createElement("div"); p.className = "rich-line";
      const h = line.match(/^#{1,6}\s+(.*)$/);
      if (h) { p.classList.add("rich-h"); appendInline(p, h[1]); }
      else appendInline(p, line);
      el.append(p);
    }
    flushCode(); // an unterminated fence still renders as a code block
  }

  if (!window.supabase || !cfg.SUPABASE_URL) {
    document.body.textContent = "Missing supabase-js or config.js";
    return;
  }
  const {
    AppDispatcher, Actions, SessionStore, MessagesStore, JobsStore, ParticipantsStore, ViewStore,
  } = window.Flux;
  const sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
  Actions.init(sb);

  // ---------- helpers ----------
  function fmtTime(iso) {
    return iso ? new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
  }
  function isOnline(machine) {
    const p = ParticipantsStore.getPresence(machine);
    return !!p && p.online && p.checked_at && Date.now() - new Date(p.checked_at).getTime() < PRESENCE_FRESH_MS;
  }
  function dotClass(p) {
    return "dot " + (p.lane === null ? "sim" : isOnline(p.machine) ? "on" : "off");
  }
  function snippet(text, n) {
    const t = (text || "").replace(/\s+/g, " ").trim();
    return t.length > n ? t.slice(0, n - 1) + "…" : t;
  }

  // ---------- summarized bodies ----------
  // A body longer than SUMMARY_LIMIT renders collapsed when the Summaries
  // preference is on: the first paragraph trimmed to ~SUMMARY_CHARS chars,
  // or the first 3 items when the first block is a list, with an ellipsis
  // when content was cut. The summary string goes through renderRich, so
  // summaries are built from text nodes only, like full bodies. Returns
  // null when nothing would be cut (the full body is shown, no toggle).
  const SUMMARY_LIMIT = 600;
  const SUMMARY_CHARS = 240;
  const BULLET_RE = /^\s*(?:[-•*]|\d+[.)])\s+/;

  function summarizeBody(text) {
    const lines = String(text || "").split("\n");
    let start = 0;
    while (start < lines.length && !lines[start].trim()) start++;
    let end = start;
    while (end < lines.length && lines[end].trim()) end++;
    const block = lines.slice(start, end);
    if (!block.length) return null;
    const rest = lines.slice(end).some((l) => l.trim());
    let summary;
    if (block.every((l) => BULLET_RE.test(l))) {
      summary = block.slice(0, 3).join("\n");
      if (block.length > 3 || rest) summary += "\n…";
    } else {
      const para = block.join("\n");
      if (para.length > SUMMARY_CHARS) {
        let cut = para.slice(0, SUMMARY_CHARS);
        const sp = cut.lastIndexOf(" ");
        if (sp > 80) cut = cut.slice(0, sp);
        summary = cut + "…";
      } else {
        summary = para;
        if (rest) summary += " …";
      }
    }
    return summary === String(text || "").trim() ? null : summary;
  }

  // Body element for a message or job result: full rich render, or the
  // collapsed summary plus a Show full / Show less toggle. Expansion is
  // ViewStore state (expandKey), so realtime repaints keep the choice.
  function buildBodyEl(text, expandKey) {
    const wrap = document.createElement("div");
    wrap.className = "body-wrap";
    const body = document.createElement("div");
    body.className = "msg-body rich";
    const full = String(text || "");
    const summary = ViewStore.areSummariesOn() && full.length > SUMMARY_LIMIT
      ? summarizeBody(full) : null;
    const expanded = summary !== null && ViewStore.isBodyExpanded(expandKey);
    renderRich(body, summary && !expanded ? summary : full);
    wrap.append(body);
    if (summary) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "summary-toggle";
      btn.textContent = expanded ? "Show less" : "Show full";
      btn.addEventListener("click", () => {
        if (ViewStore.isBodyExpanded(expandKey)) Actions.collapseBody(expandKey);
        else Actions.expandBody(expandKey);
      });
      wrap.append(btn);
    }
    return wrap;
  }

  function buildMsgEl(r) {
    const el = document.createElement("div");
    el.className = "msg";
    const who = r.kind === "user" ? (r.sender || "Isaac") : (r.agent || r.sender || "System");
    el.style.setProperty("--agent", colorFor(who));
    const head = document.createElement("div");
    head.className = "msg-head";
    head.append(makeAvatar(who));
    const add = (cls, text) => {
      if (!text) return;
      const s = document.createElement("span");
      s.className = cls; s.textContent = text; head.append(s);
    };
    add("sender", r.sender || "unknown");
    add("badge " + r.kind, r.kind);
    add("agent", r.agent && "agent: " + r.agent);
    add("machine", r.machine && "@ " + r.machine);
    add("time", fmtTime(r.created_at));
    // DOM built from text nodes only: agent output is never parsed as HTML
    el.append(head, buildBodyEl(r.content || "", "msg:" + r.id));
    return el;
  }

  // Repaint a scrolling list without moving what Isaac is reading.
  // Near the bottom (<100px from the end) the list sticks to the new
  // bottom when a reply lands: the only motion he asked for. Scrolled
  // up, his position is restored. `mode` says where new height lands:
  // message threads append below the reader, so only a shrink above
  // (a deleted or collapsed message) shifts the view; the #dispatch
  // list prepends new jobs at the top, so the full delta applies.
  function repaintList(el, render, mode) {
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 100;
    const prevTop = el.scrollTop;
    const prevHeight = el.scrollHeight;
    render();
    if (nearBottom) { el.scrollTop = el.scrollHeight; return; }
    const delta = el.scrollHeight - prevHeight;
    el.scrollTop = mode === "prepend" ? prevTop + delta : prevTop + Math.min(0, delta);
  }

  function fillThread(box, rows) {
    repaintList(box, () => box.replaceChildren(...rows.map(buildMsgEl)), "append");
  }

  function buildJobEl(job, compact) {
    const el = document.createElement("div");
    el.className = "job-card";
    el.style.setProperty("--agent", colorFor(job.agent || "System"));
    const head = document.createElement("div");
    head.className = "msg-head";
    const add = (cls, text) => {
      if (!text) return;
      const s = document.createElement("span");
      s.className = cls; s.textContent = text; head.append(s);
    };
    head.append(makeAvatar(job.agent || "System"));
    add("sender", job.agent || job.lane || "job");
    add("badge job-" + job.status, job.status);
    add("machine", job.target_machine && "@ " + job.target_machine);
    add("time", fmtTime(job.created_at));
    el.append(head);
    if (job.prompt) {
      const p = document.createElement("div");
      p.className = "job-prompt";
      p.textContent = compact ? snippet(job.prompt, 140) : job.prompt;
      el.append(p);
    }
    const bodyText = job.status === "failed" ? job.error : job.result;
    if (bodyText) {
      const b = document.createElement("div");
      if (compact) { b.className = "msg-body"; b.textContent = snippet(bodyText, 220); el.append(b); }
      else el.append(buildBodyEl(bodyText, "job:" + job.id));
    } else if (job.status === "pending" || job.status === "running") {
      const b = document.createElement("div");
      b.className = "msg-body dim";
      b.textContent = job.status === "pending" ? "Queued…" : "Running…";
      el.append(b);
    }
    return el;
  }

  // ---------- DM membership ----------
  function dmKey(p) { return p.lane === null ? "meta" : p.lane; }
  function dmParticipant(lane) { return ParticipantsStore.getAll().find((x) => dmKey(x) === lane); }
  function dmRows(p) {
    const keys = p.lane === null ? ["meta", "Meta AI"] : [p.lane, p.name];
    return MessagesStore.getSorted().filter((r) => {
      if (!keys.includes(r.agent)) return false;
      const job = r.job_id ? JobsStore.getById(r.job_id) : null;
      if (job && job.kind === "dispatch") return false; // dispatches live in #dispatch
      return true;
    });
  }

  // ---------- pane subscriptions ----------
  // key(): everything the pane reads from SessionStore and ViewStore, or false
  // when the pane is not on screen. A change from only those two stores repaints
  // the pane only if its key changed. A data-store change always repaints it.
  const panes = [];
  function pane(stores, key, render) {
    const p = { key, render, lastKey: undefined, dirty: false, dataDirty: false };
    stores.forEach((store) => store.addListener(() => {
      p.dirty = true;
      if (store !== SessionStore && store !== ViewStore) p.dataDirty = true;
    }));
    panes.push(p);
  }
  function paint(p) {
    const key = p.key();
    const skip = key === false || (!p.dataDirty && key === p.lastKey);
    p.dirty = false; p.dataDirty = false; p.lastKey = key;
    if (!skip) p.render();
  }
  // One flush per dispatch, so a pane renders at most once per action.
  // Subscriptions last as long as the page, so nothing unsubscribes.
  AppDispatcher.onDispatchEnd(() => panes.filter((p) => p.dirty).forEach(paint));

  // Key for a pane that is on screen only when signed in and `visible` is true.
  const when = (visible, ...parts) => () =>
    SessionStore.isSignedIn() && visible() ? JSON.stringify(parts.map((f) => f())) : false;
  const onTab = (name) => () => ViewStore.getTab() === name;
  const inDmThread = () => ViewStore.getTab() === "dms" && ViewStore.getDmLane() !== undefined;
  const inDmList = () => ViewStore.getTab() === "dms" && ViewStore.getDmLane() === undefined;
  const inChannel = (id) => () => ViewStore.getTab() === "channels" && ViewStore.getActiveChannel() === id;

  // Registration order is paint order: layout first, so a thread is visible and
  // the composer is in place before the thread measures its scroll position.

  // ---------- rendering: shell ----------
  pane(
    [SessionStore, ViewStore],
    () => JSON.stringify([SessionStore.isSignedIn(), ViewStore.getTab(),
      ViewStore.getDmLane() ?? null, ViewStore.getActiveChannel()]),
    () => {
      const signedIn = SessionStore.isSignedIn();
      $("login").hidden = signedIn;
      $("app").hidden = !signedIn;
      if (!signedIn) return;
      const tab = ViewStore.getTab();
      document.querySelectorAll(".tab").forEach((b) => {
        if (b.dataset.tab === tab) b.setAttribute("aria-current", "page");
        else b.removeAttribute("aria-current");
      });
      $("view-status").hidden = tab !== "status";
      $("view-dms").hidden = tab !== "dms";
      $("view-channels").hidden = tab !== "channels";
      if (tab === "dms") {
        const inThread = ViewStore.getDmLane() !== undefined;
        $("dm-list-wrap").hidden = inThread;
        $("dm-thread").hidden = !inThread;
      }
      if (tab === "channels") {
        const active = ViewStore.getActiveChannel();
        $("ch-list-wrap").hidden = active !== null;
        $("ch-thread").hidden = active === null;
        if (active !== null) {
          $("ch-title").textContent = active === "general" ? "#general" : "#dispatch";
          $("general-wrap").hidden = active !== "general";
          $("dispatch-wrap").hidden = active === "general";
        }
      }
    },
  );

  // ---------- rendering: composer placement ----------
  function placeComposer() {
    const composer = $("composer");
    const status = $("status");
    const inDm = inDmThread();
    let slot = null;
    if (inDm) slot = $("dm-thread").querySelector(".composer-slot");
    if (inChannel("general")()) slot = $("general-wrap").querySelector(".composer-slot");
    const home = slot || $("app");
    // Move only when the parent changes: re-appending drops input focus.
    if (composer.parentNode !== home) home.append(composer, status);
    composer.hidden = !slot; status.hidden = !slot;
    // DM mode: fixed recipient, no target picker. Channel mode: picker visible.
    $("c-target").hidden = inDm;
    const to = $("c-to");
    to.hidden = !inDm;
    if (inDm) {
      const p = dmParticipant(ViewStore.getDmLane());
      to.textContent = "To · " + (p ? p.name : "");
    }
  }
  pane(
    [SessionStore, ViewStore],
    when(() => true, () => ViewStore.getTab(), () => ViewStore.getDmLane() ?? null, () => ViewStore.getActiveChannel()),
    placeComposer,
  );

  // ---------- rendering: small panes ----------
  pane(
    [SessionStore, ViewStore],
    () => ViewStore.getStatusText(),
    () => { $("status").textContent = ViewStore.getStatusText(); },
  );

  pane(
    [SessionStore],
    () => SessionStore.getLoginError(),
    () => { $("login-error").textContent = SessionStore.getLoginError(); },
  );

  pane(
    [SessionStore, ViewStore],
    () => String(ViewStore.isClearArmed()), // never the boolean false: that means "off screen"
    () => {
      const armed = ViewStore.isClearArmed();
      const btn = $("clear-room");
      btn.textContent = armed ? "Tap again to confirm" : "Clear room";
      btn.classList.toggle("danger", armed);
    },
  );

  pane([SessionStore, JobsStore], when(() => true), () => {
    const active = JobsStore.getActiveCount();
    const badge = $("jobs-badge");
    badge.hidden = active === 0;
    badge.textContent = active ? String(active) : "";
  });

  pane(
    [SessionStore, ViewStore],
    () => (SessionStore.isSignedIn() ? String(ViewStore.areSummariesOn()) : false),
    () => {
      const on = ViewStore.areSummariesOn();
      const btn = $("summaries-toggle");
      btn.textContent = "Summaries: " + (on ? "On" : "Off");
      btn.setAttribute("aria-pressed", String(on));
    },
  );

  // ---------- rendering: appearance ----------
  // The choices themselves live in CSS: this pane only mirrors the
  // ViewStore object onto the <html> data attributes style.css reads,
  // and keeps the panel and its options' pressed states in sync.
  pane(
    [SessionStore, ViewStore],
    () => JSON.stringify([ViewStore.getAppearance(), ViewStore.isAppearancePanelOpen()]),
    () => {
      const ap = ViewStore.getAppearance();
      const rootEl = document.documentElement;
      rootEl.dataset.accent = ap.accent;
      rootEl.dataset.textSize = ap.textSize;
      rootEl.dataset.density = ap.density;
      rootEl.dataset.tint = ap.tint;
      const open = ViewStore.isAppearancePanelOpen();
      $("appearance-panel").hidden = !open;
      $("appearance-toggle").setAttribute("aria-pressed", String(open));
      document.querySelectorAll(".ap-opt").forEach((b) => {
        b.setAttribute("aria-pressed", String(ap[b.dataset.ap] === b.dataset.value));
      });
    },
  );

  // ---------- rendering: status ----------
  pane([SessionStore, ViewStore, ParticipantsStore], when(onTab("status")), () => {
    $("st-machines").replaceChildren(...ParticipantsStore.getMachines().map((m) => {
      const li = document.createElement("li");
      li.className = "row-item static";
      const dot = document.createElement("span");
      dot.className = "dot " + (isOnline(m.id) ? "on" : "off");
      const label = document.createElement("span");
      label.className = "row-main";
      const pr = ParticipantsStore.getPresence(m.id);
      const name = document.createElement("span");
      name.className = "row-name"; name.textContent = m.label;
      const sub = document.createElement("small");
      sub.textContent = pr && pr.checked_at
        ? (isOnline(m.id) ? "online" : "offline") + " · checked " + fmtTime(pr.checked_at)
        : "no data yet";
      label.append(name, sub);
      li.append(dot, label);
      return li;
    }));
    $("st-participants").replaceChildren(...ParticipantsStore.getAll().map((p) => {
      const li = document.createElement("li");
      li.className = "row-item static";
      const dot = document.createElement("span");
      dot.className = dotClass(p);
      const label = document.createElement("span");
      label.className = "row-main";
      const name = document.createElement("span");
      name.className = "row-name"; name.textContent = p.name; name.style.color = colorFor(p.name);
      const sub = document.createElement("small");
      sub.textContent = p.role + (p.machine ? " · " + (isOnline(p.machine) ? "online" : "offline") : "");
      label.append(name, sub);
      li.append(dot, label);
      return li;
    }));
  });

  pane([SessionStore, ViewStore, JobsStore], when(onTab("status")), () => {
    $("st-jobs").replaceChildren(...JobsStore.getSorted().slice(0, 8).map((j) => buildJobEl(j, true)));
  });

  // ---------- rendering: DMs ----------
  pane([SessionStore, ViewStore, MessagesStore, JobsStore, ParticipantsStore], when(inDmList), () => {
    $("dm-list").replaceChildren(...ParticipantsStore.getAll().map((p) => {
      const rows = dmRows(p);
      const last = rows[rows.length - 1];
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "row-item";
      const dot = document.createElement("span");
      dot.className = dotClass(p);
      const main = document.createElement("span");
      main.className = "row-main";
      const name = document.createElement("span");
      name.className = "row-name"; name.textContent = p.name; name.style.color = colorFor(p.name);
      const sub = document.createElement("small");
      sub.textContent = last ? snippet(last.content, 60) : p.role;
      main.append(name, sub);
      btn.append(dot, main);
      if (last) {
        const t = document.createElement("span");
        t.className = "row-time"; t.textContent = fmtTime(last.created_at);
        btn.append(t);
      }
      btn.addEventListener("click", () => Actions.openDm(dmKey(p)));
      li.append(btn);
      return li;
    }));
  });

  pane([SessionStore, ViewStore, ParticipantsStore], when(inDmThread, () => ViewStore.getDmLane()), () => {
    const p = dmParticipant(ViewStore.getDmLane());
    if (!p) return;
    $("dm-title").textContent = p.name;
    $("dm-title").style.color = colorFor(p.name);
    $("dm-presence").textContent = p.lane === null ? "simulated only" : isOnline(p.machine) ? "online" : "offline";
  });

  pane([SessionStore, ViewStore, MessagesStore, JobsStore], when(inDmThread, () => ViewStore.getDmLane(), () => ViewStore.areSummariesOn(), () => ViewStore.getBodyStamp()), () => {
    const p = dmParticipant(ViewStore.getDmLane());
    if (p) fillThread($("dm-messages"), dmRows(p));
  });

  // ---------- rendering: channels ----------
  pane([SessionStore, ViewStore, MessagesStore, JobsStore], when(inChannel(null)), () => {
    const all = MessagesStore.getSorted();
    const last = all[all.length - 1];
    const active = JobsStore.getActiveCount();
    const defs = [
      { id: "general", name: "#general", desc: "Everyone · the shared room", last: last ? snippet(last.content, 60) : "", time: last && fmtTime(last.created_at) },
      { id: "dispatch", name: "#dispatch", desc: "Live Dispatch jobs", last: active ? active + " job(s) in flight" : "No jobs in flight", time: "" },
    ];
    $("ch-list").replaceChildren(...defs.map((d) => {
      const li = document.createElement("li");
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "row-item";
      const main = document.createElement("span");
      main.className = "row-main";
      const name = document.createElement("span");
      name.className = "row-name"; name.textContent = d.name;
      const sub = document.createElement("small");
      sub.textContent = d.last || d.desc;
      main.append(name, sub);
      btn.append(main);
      if (d.time) {
        const t = document.createElement("span");
        t.className = "row-time"; t.textContent = d.time;
        btn.append(t);
      }
      btn.addEventListener("click", () => Actions.selectChannel(d.id));
      li.append(btn);
      return li;
    }));
  });

  pane([SessionStore, ViewStore, MessagesStore], when(inChannel("general"), () => ViewStore.areSummariesOn(), () => ViewStore.getBodyStamp()), () => {
    fillThread($("ch-messages"), MessagesStore.getSorted());
  });

  pane([SessionStore, ViewStore, JobsStore], when(inChannel("dispatch"), () => ViewStore.areSummariesOn(), () => ViewStore.getBodyStamp()), () => {
    const dispatches = JobsStore.getSorted().filter((j) => j.kind === "dispatch");
    repaintList($("dispatch-wrap"), () => {
      $("jobs-list").replaceChildren(...dispatches.map((j) => buildJobEl(j, false)));
    }, "prepend");
  });

  // ---------- view switching ----------
  document.querySelectorAll(".tab").forEach((b) => {
    b.addEventListener("click", () => Actions.selectTab(b.dataset.tab));
  });
  $("dm-back").addEventListener("click", () => Actions.openDmList());
  $("ch-back").addEventListener("click", () => Actions.openChannelList());

  // ---------- auth ----------
  $("login-form").addEventListener("submit", (e) => {
    e.preventDefault();
    Actions.signIn($("email").value.trim(), $("password").value);
  });

  $("sign-out").addEventListener("click", () => Actions.signOut());

  // ---------- sending ----------
  function fillSelects() {
    const all = ParticipantsStore.getAll();
    const live = all.filter((p) => p.lane);
    $("c-target").replaceChildren(
      new Option("Room (goes to Muse)", "room"),
      ...all.map((p) => new Option(p.lane ? p.name : p.name + " (simulated only)", p.lane || "meta")),
    );
    $("d-lane").replaceChildren(...live.map((p) => new Option(p.name, p.lane)));
  }

  $("composer").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("c-text").value.trim();
    if (!text) return;
    const target = inDmThread() ? ViewStore.getDmLane() : $("c-target").value;
    Actions.sendMessage(text, target, () => { $("c-text").value = ""; growComposer(); });
  });

  // The composer is a wrapping textarea: it grows with the text up to
  // ~5 lines (120px), then scrolls internally, so it can never push the
  // header or tab bar out of the fixed shell. Enter sends (the old
  // single-line behavior); Shift+Enter inserts a line break.
  function growComposer() {
    const field = $("c-text");
    field.style.height = "auto";
    field.style.height = Math.min(field.scrollHeight, 120) + "px";
  }
  $("c-text").addEventListener("input", growComposer);
  $("c-text").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    const form = $("composer");
    if (form.requestSubmit) form.requestSubmit();
    else form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

  $("dispatch-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const prompt = $("d-prompt").value.trim();
    if (!prompt) return;
    Actions.sendDispatch({
      lane: $("d-lane").value, prompt,
      classification: $("d-complexity").value, route_mode: $("d-route").value,
    }, () => { $("d-prompt").value = ""; });
  });

  // ---------- clear room (two taps; jobs audit is kept) ----------
  $("clear-room").addEventListener("click", () => {
    if (ViewStore.isClearArmed()) Actions.confirmClear();
    else Actions.armClear();
  });

  $("summaries-toggle").addEventListener("click", () => Actions.setSummaries(!ViewStore.areSummariesOn()));

  // ---------- appearance ----------
  $("appearance-toggle").addEventListener("click", () => Actions.setAppearancePanel(!ViewStore.isAppearancePanelOpen()));
  $("appearance-close").addEventListener("click", () => Actions.setAppearancePanel(false));
  $("appearance-reset").addEventListener("click", () => Actions.resetAppearance());
  document.querySelectorAll(".ap-opt").forEach((b) => {
    b.addEventListener("click", () => Actions.setAppearance({ [b.dataset.ap]: b.dataset.value }));
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && ViewStore.isAppearancePanelOpen()) Actions.setAppearancePanel(false);
  });

  // ---------- startup ----------
  fillSelects();
  Actions.loadSummariesPref(); // device preference: Summaries on/off (default On)
  Actions.loadAppearancePref(); // device preference: appearance (default Lime / Standard / Comfortable / Soft)
  panes.forEach(paint); // initial full paint
  Actions.watchAuth();
  setInterval(() => Actions.agePresence(), 30000);
})();
