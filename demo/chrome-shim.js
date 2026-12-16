// Stands in for the extension APIs and the backend so the real popup
// (extension/popup.html and popup.js, unchanged) runs on a normal web page.
// The syllabus starts from backend/mock_syllabus.json and changes are kept
// in this browser's localStorage. The progress maths follows backend/main.py.
(function () {
  const PREFIX = "vidya-demo:";
  const listeners = [];

  function area(name) {
    const key = k => PREFIX + name + ":" + k;
    const read = k => {
      const raw = localStorage.getItem(key(k));
      return raw === null ? undefined : JSON.parse(raw);
    };
    return {
      async get(query) {
        const out = {};
        if (typeof query === "string") query = [query];
        if (Array.isArray(query)) {
          for (const k of query) { const v = read(k); if (v !== undefined) out[k] = v; }
        } else {
          for (const [k, def] of Object.entries(query || {})) { const v = read(k); out[k] = v === undefined ? def : v; }
        }
        return out;
      },
      async set(items) {
        const changes = {};
        for (const [k, v] of Object.entries(items)) {
          changes[k] = { oldValue: read(k), newValue: v };
          localStorage.setItem(key(k), JSON.stringify(v));
        }
        listeners.forEach(fn => fn(changes, name));
      },
      async remove(k) {
        const changes = { [k]: { oldValue: read(k) } };
        localStorage.removeItem(key(k));
        listeners.forEach(fn => fn(changes, name));
      },
    };
  }

  window.chrome = {
    storage: { local: area("local"), sync: area("sync"), onChanged: { addListener: fn => listeners.push(fn) } },
    tabs: {
      query: async () => [{ id: 1, url: location.href }],
      create: ({ url }) => window.open(url, "_blank", "noopener"),
      captureVisibleTab: async () => { throw new Error("not in a browser tab"); },
    },
    scripting: { executeScript: async () => { throw new Error("not in a browser tab"); } },
    runtime: {
      sendMessage: async message => {
        if (message?.type !== "ask") return;
        const p = message.payload;
        await window.chrome.storage.local.set({ currentAsk: {
          question: p.question, videoTitle: p.videoTitle, timestamp: p.timestamp, startedAt: Date.now(),
          status: "error",
          message: "Answers come from Gemini through the backend, which this page doesn't have. " +
            "Install the extension and run the backend with a Gemini key to ask about a lecture (see the README).",
        } });
      },
    },
  };

  // ---- Backend ----

  const SYLLABUS_KEY = PREFIX + "syllabus";
  const syllabusReady = (async () => {
    const saved = localStorage.getItem(SYLLABUS_KEY);
    if (saved) return JSON.parse(saved);
    const res = await fetch("mock_syllabus.json");
    const data = await res.json();
    // Give the sample's finished topics completion times over the last few days,
    // so the streak line has something to show.
    let n = 0;
    for (const sub of data.subjects) for (const t of sub.topics) {
      if (t.status === "completed") t.completed_at = new Date(Date.now() - (n++ % 4) * 864e5).toISOString();
    }
    return data;
  })();
  const save = s => localStorage.setItem(SYLLABUS_KEY, JSON.stringify(s));

  function recalcHours(subject) {
    const topics = subject.topics;
    const done = topics.filter(t => t.status === "completed").length;
    subject.completed_hours = topics.length ? Math.round(done / topics.length * subject.total_hours) : 0;
  }

  function summary(subject) {
    const total = subject.total_hours, done = subject.completed_hours;
    const names = status => subject.topics.filter(t => t.status === status).map(t => t.name);
    const inProgress = names("in_progress"), notStarted = names("not_started");
    const current = inProgress.length ? inProgress[0]
      : notStarted.length ? `Next: ${notStarted[0]}`
      : subject.topics.length ? "All done!" : "No topics yet";
    const remaining = total - done;
    let daysLeft = null, hoursPerWeek = null;
    if (subject.exam_date) {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      daysLeft = Math.round((new Date(subject.exam_date + "T00:00:00") - today) / 86400000);
      if (daysLeft > 0 && remaining > 0) hoursPerWeek = Math.ceil(remaining / daysLeft * 7 * 10) / 10;
    }
    return {
      id: subject.id, name: subject.name, exam_date: subject.exam_date || null,
      days_left: daysLeft, hours_per_week: hoursPerWeek,
      percent: total ? Math.round(done / total * 100) : 0,
      completed_hours: done, total_hours: total, remaining_hours: remaining,
      current_topic: current, topics: subject.topics,
    };
  }

  class HttpError extends Error { constructor(status, detail) { super(detail); this.status = status; } }

  async function handle(method, url, body) {
    const s = await syllabusReady;
    const find = id => {
      const subject = s.subjects.find(x => x.id === id);
      if (!subject) throw new HttpError(404, "Subject not found");
      return subject;
    };
    const q = url.searchParams;
    const path = url.pathname.replace(/^.*?(\/(progress|health|ask)\b)/, "$1");

    if (path === "/health") return { status: "ok", demo: true, access_key_required: false };
    if (path === "/progress" && method === "GET") {
      return { student: s.student, branch: s.branch, semester: s.semester, subjects: s.subjects.map(summary) };
    }
    if (path === "/progress" && method === "PUT") {
      const subjects = [];
      const seen = new Set();
      for (const sub of body.subjects || []) {
        if (!sub.name || !(sub.total_hours > 0)) throw new HttpError(422, "Each subject needs a name and total_hours");
        let id = sub.id;
        if (!id || seen.has(id)) id = `${sub.name.toLowerCase().replace(/[^a-z0-9]/g, "_").slice(0, 12)}_${Math.random().toString(16).slice(2, 6)}`;
        seen.add(id);
        const topics = new Map();
        for (const t of sub.topics || []) {
          const name = (t.name || "").trim();
          if (!name || topics.has(name)) continue;
          const topic = { name, status: t.status || "not_started" };
          if (topic.status === "completed" && t.completed_at) topic.completed_at = t.completed_at;
          topics.set(name, topic);
        }
        const subject = { id, name: sub.name.trim(), total_hours: Number(sub.total_hours), completed_hours: 0,
          topics: [...topics.values()] };
        if (sub.exam_date) subject.exam_date = sub.exam_date;
        recalcHours(subject);
        subjects.push(subject);
      }
      s.student = body.student || s.student;
      s.branch = body.branch || s.branch;
      s.semester = body.semester || s.semester;
      s.subjects = subjects;
      save(s);
      return { ok: true, subjects: subjects.length };
    }
    if (path === "/progress/topic") {
      if (method === "PATCH") {
        const subject = find(body.subject_id);
        const topic = subject.topics.find(t => t.name === body.topic_name);
        if (!topic) throw new HttpError(404, "Topic not found");
        const old = topic.status;
        topic.status = body.status;
        if (body.status !== "completed") delete topic.completed_at;
        else if (old !== "completed" || !topic.completed_at) topic.completed_at = new Date().toISOString();
        recalcHours(subject); save(s);
        return { ok: true, old_status: old, new_status: body.status, subject: summary(subject) };
      }
      const subject = find(q.get("subject_id"));
      if (method === "POST") {
        const name = (body.name || "").trim();
        if (!name) throw new HttpError(422, "Topic name can't be blank");
        if (subject.topics.some(t => t.name === name)) throw new HttpError(409, "Topic already exists");
        subject.topics.push({ name, status: "not_started" });
      } else if (method === "DELETE") {
        const before = subject.topics.length;
        subject.topics = subject.topics.filter(t => t.name !== q.get("topic_name"));
        if (subject.topics.length === before) throw new HttpError(404, "Topic not found");
      }
      recalcHours(subject); save(s);
      return { ok: true, subject: summary(subject) };
    }
    if (path === "/progress/subject" && method === "POST") {
      const name = (body.name || "").trim();
      if (!name) throw new HttpError(422, "Subject name can't be blank");
      const slug = name.toLowerCase().replace(/[^a-z0-9]/g, "_").slice(0, 12);
      const subject = {
        id: `${slug}_${Math.random().toString(16).slice(2, 6)}`, name,
        total_hours: Number(body.total_hours), completed_hours: 0,
        topics: [...new Set((body.topics || []).map(t => t.trim()).filter(Boolean))].map(t => ({ name: t, status: "not_started" })),
      };
      if (body.exam_date) subject.exam_date = body.exam_date;
      s.subjects.push(subject); save(s);
      return { ok: true, subject: summary(subject) };
    }
    const m = /^\/progress\/subject\/(.+)$/.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (method === "DELETE") {
        find(id);
        s.subjects = s.subjects.filter(x => x.id !== id); save(s);
        return { ok: true };
      }
      const subject = find(id);
      if (body.exam_date) subject.exam_date = body.exam_date; else delete subject.exam_date;
      save(s);
      return { ok: true, subject: summary(subject) };
    }
    throw new HttpError(404, "Not Found");
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url, location.href);
    if (!/\/(progress|health|ask)\b/.test(url.pathname)) return realFetch(input, init);
    const method = (init.method || "GET").toUpperCase();
    try {
      const body = await handle(method, url, init.body ? JSON.parse(init.body) : {});
      return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
    } catch (err) {
      return new Response(JSON.stringify({ detail: err.message }), { status: err.status || 500 });
    }
  };

  window.vidyaDemoReset = () => {
    Object.keys(localStorage).filter(k => k.startsWith(PREFIX)).forEach(k => localStorage.removeItem(k));
  };
})();
