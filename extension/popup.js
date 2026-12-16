const DEFAULT_API_BASE = "http://127.0.0.1:3000";
let apiBase = DEFAULT_API_BASE;
let accessKey = "";

const progressContainer = document.getElementById("progress-container");
const expanded = new Set(); // subject ids whose topic list is open

// ---- Helpers ----

// Build an element. Strings always go in as text, never as HTML: topic names,
// video titles and model answers are not trusted markup.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key === "text") node.textContent = value;
    else if (key === "dataset") Object.assign(node.dataset, value);
    else if (key === "style") node.style.cssText = value;
    else node.setAttribute(key, value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

async function api(path, options = {}) {
  const headers = {};
  if (options.body) headers["Content-Type"] = "application/json";
  if (accessKey) headers["X-Access-Key"] = accessKey;
  const res = await fetch(apiBase + path, { ...options, headers });
  let data = null;
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) {
    const message = (data && (data.detail || data.answer)) || `Request failed (${res.status})`;
    const err = new Error(typeof message === "string" ? message : "Invalid request");
    err.status = res.status;
    throw err;
  }
  return data;
}

function spinner() {
  return el("div", { class: "loading-state" }, el("div", { class: "spinner" }));
}

// ---- Tab switching ----

document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".tab-content").forEach(p => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`panel-${tab.dataset.tab}`).classList.add("active");
  });
});

// ---- Progress ----

function statusIcon(status) {
  if (status === "completed") return "✓";
  if (status === "in_progress") return "▶";
  return "○";
}

function topicRow(subject, topic) {
  const button = (action, label, title) =>
    el("button", { class: `t-btn ${action}-btn`, title, dataset: { action } }, label);

  return el("div", { class: "topic-row", dataset: { topic: topic.name, status: topic.status } },
    el("span", { class: `topic-icon ${topic.status}`, text: statusIcon(topic.status) }),
    el("span", { class: "topic-name", text: topic.name }),
    el("div", { class: "topic-actions" },
      topic.status !== "completed" && button("done", "✓", "Mark done"),
      topic.status !== "in_progress" && button("active", "▶", "Mark active"),
      topic.status !== "not_started" && button("reset", "↺", "Reset"),
      button("find", "🔍", "Find lectures on YouTube"),
      button("remove-topic", "✕", "Remove topic")));
}

function youtubeSearchUrl(subjectName, topicName) {
  const query = `${topicName} ${subjectName} lecture`;
  return `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
}

function examLine(subject) {
  if (!subject.exam_date) return null;
  const d = subject.days_left;
  let text;
  if (d < 0) text = `Exam was ${-d} day${d === -1 ? "" : "s"} ago`;
  else if (d === 0) text = "Exam today";
  else text = `Exam in ${d} day${d === 1 ? "" : "s"}`;
  if (subject.hours_per_week) text += ` · ${subject.hours_per_week} h/week to finish`;
  else if (subject.remaining_hours === 0 && d >= 0) text += " · all covered";
  const urgent = d >= 0 && d <= 7 && subject.remaining_hours > 0;
  return el("div", { class: `exam-line${urgent ? " urgent" : ""}`, text });
}

function subjectCard(subject) {
  const level = subject.percent >= 80 ? "high" : subject.percent >= 40 ? "mid" : "low";
  const open = expanded.has(subject.id);

  return el("div", { class: "subject-card", dataset: { subjectId: subject.id } },
    el("div", { class: "subject-header", dataset: { action: "toggle" } },
      el("div", { class: "subject-title-row" },
        el("span", { class: "subject-name", text: subject.name }),
        el("span", { class: `subject-pct ${level}`, text: `${subject.percent}%` })),
      el("div", { class: "progress-bar-track" },
        el("div", { class: `progress-bar-fill ${level}`, style: `width: ${subject.percent}%` })),
      el("div", { class: "subject-meta" },
        el("span", { text: `${subject.completed_hours}/${subject.total_hours} hrs` }),
        el("span", { class: "current-topic", text: `▶ ${subject.current_topic}` }),
        el("span", { class: "expand-hint", text: open ? "↑ hide" : "↓ topics" })),
      examLine(subject)),
    el("div", { class: `topic-list${open ? "" : " hidden"}` },
      subject.topics.map(topic => topicRow(subject, topic)),
      el("form", { class: "add-topic-row", dataset: { action: "add-topic" } },
        el("input", { type: "text", class: "add-topic-input", placeholder: "New topic...", maxlength: "200" }),
        el("button", { type: "submit", class: "t-btn add-topic-btn", title: "Add topic" }, "+")),
      el("form", { class: "exam-row", dataset: { action: "exam-date" } },
        el("label", { text: "Exam date" },
          el("input", { type: "date", class: "exam-input", value: subject.exam_date || "" })),
        el("button", { type: "submit", class: "t-btn", title: "Save exam date" }, "Save")),
      el("button", { class: "delete-subject-btn", dataset: { action: "delete-subject" } }, "Delete subject")));
}

// Topics finished per day, for "N-day streak · M topics this week" above the cards.
const subjectsById = new Map();

function localDay(date) {
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`;
}

function renderStreak() {
  const line = document.getElementById("streak-line");
  const stamps = [...subjectsById.values()].flatMap(s => s.topics)
    .filter(t => t.status === "completed" && t.completed_at)
    .map(t => new Date(t.completed_at));
  if (!stamps.length) { line.classList.add("hidden"); return; }

  const days = new Set(stamps.map(localDay));
  const day = new Date();
  // A streak still counts until the end of today, so start from yesterday if nothing's done yet today.
  if (!days.has(localDay(day))) day.setDate(day.getDate() - 1);
  let streak = 0;
  while (days.has(localDay(day))) { streak++; day.setDate(day.getDate() - 1); }
  const weekAgo = Date.now() - 7 * 864e5;
  const week = stamps.filter(d => d.getTime() > weekAgo).length;

  const parts = [];
  if (streak) parts.push(el("span", null, el("strong", { text: `${streak}-day` }), " streak"));
  parts.push(el("span", null, el("strong", { text: String(week) }), ` topic${week === 1 ? "" : "s"} done in the last 7 days`));
  line.replaceChildren(...parts.flatMap((p, i) => i ? [" · ", p] : [p]));
  line.classList.remove("hidden");
}

function showProgressError(message) {
  progressContainer.replaceChildren(
    el("div", { class: "error-state" },
      el("p", null, message)));
}

async function loadProgress() {
  progressContainer.replaceChildren(spinner());
  try {
    const data = await api("/progress");
    subjectsById.clear();
    data.subjects.forEach(s => subjectsById.set(s.id, s));
    renderStreak();
    if (!data.subjects.length) {
      progressContainer.replaceChildren(
        el("p", { class: "placeholder-hint", text: "No subjects yet. Add one from the + Add tab." }));
      return;
    }
    progressContainer.replaceChildren(...data.subjects.map(subjectCard));
  } catch (err) {
    if (err.status) {
      // the server answered, so it's up: say what it objected to
      showProgressError(el("span", null, err.message));
      return;
    }
    showProgressError(el("span", null,
      `Can't reach the backend at ${apiBase}. Start it with `,
      el("code", { text: "uvicorn main:app --port 3000" }),
      " or change the URL in the + Add tab."));
  }
}

function replaceCard(subject) {
  subjectsById.set(subject.id, subject);
  renderStreak();
  const old = progressContainer.querySelector(`[data-subject-id="${CSS.escape(subject.id)}"]`);
  const card = subjectCard(subject);
  if (old) old.replaceWith(card); else progressContainer.append(card);
}

// One delegated handler for every card, including ones added later.
progressContainer.addEventListener("click", async e => {
  const target = e.target.closest("[data-action]");
  if (!target || target.dataset.action === "add-topic" || target.dataset.action === "exam-date") return;
  const card = target.closest(".subject-card");
  if (!card) return;
  const subjectId = card.dataset.subjectId;
  const action = target.dataset.action;

  if (action === "toggle") {
    expanded.has(subjectId) ? expanded.delete(subjectId) : expanded.add(subjectId);
    card.querySelector(".topic-list").classList.toggle("hidden");
    card.querySelector(".expand-hint").textContent = expanded.has(subjectId) ? "↑ hide" : "↓ topics";
    return;
  }

  e.stopPropagation();

  if (action === "find") {
    const subjectName = card.querySelector(".subject-name").textContent;
    const topicName = target.closest(".topic-row").dataset.topic;
    chrome.tabs.create({ url: youtubeSearchUrl(subjectName, topicName) });
    return;
  }

  target.disabled = true;
  try {
    if (action === "delete-subject") {
      const name = card.querySelector(".subject-name").textContent;
      if (!confirm(`Delete "${name}" and all its topics?`)) { target.disabled = false; return; }
      await api(`/progress/subject/${encodeURIComponent(subjectId)}`, { method: "DELETE" });
      expanded.delete(subjectId);
      subjectsById.delete(subjectId);
      renderStreak();
      card.remove();
      if (!progressContainer.querySelector(".subject-card")) loadProgress();
      return;
    }

    const topicName = target.closest(".topic-row").dataset.topic;
    let result;
    if (action === "remove-topic") {
      const query = new URLSearchParams({ subject_id: subjectId, topic_name: topicName });
      result = await api(`/progress/topic?${query}`, { method: "DELETE" });
    } else {
      const status = { done: "completed", active: "in_progress", reset: "not_started" }[action];
      result = await api("/progress/topic", {
        method: "PATCH",
        body: JSON.stringify({ subject_id: subjectId, topic_name: topicName, status }),
      });
    }
    replaceCard(result.subject);
  } catch (err) {
    target.disabled = false;
    target.title = err.message;
  }
});

progressContainer.addEventListener("submit", async e => {
  e.preventDefault();
  const form = e.target;
  if (form.dataset.action === "exam-date") {
    const subjectId = form.closest(".subject-card").dataset.subjectId;
    const value = form.querySelector("input").value;  // "" clears the date
    try {
      const result = await api(`/progress/subject/${encodeURIComponent(subjectId)}`, {
        method: "PATCH",
        body: JSON.stringify({ exam_date: value || null }),
      });
      replaceCard(result.subject);
    } catch (err) {
      form.querySelector("button").title = err.message;
    }
    return;
  }
  const input = form.querySelector("input");
  const name = input.value.trim();
  if (!name) return;
  const subjectId = form.closest(".subject-card").dataset.subjectId;
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const result = await api(`/progress/topic?subject_id=${encodeURIComponent(subjectId)}`, {
      method: "POST",
      body: JSON.stringify({ name }),
    });
    replaceCard(result.subject);
    progressContainer.querySelector(`[data-subject-id="${CSS.escape(subjectId)}"] .add-topic-input`)?.focus();
  } catch (err) {
    button.disabled = false;
    input.setCustomValidity(err.message);
    input.reportValidity();
    input.addEventListener("input", () => input.setCustomValidity(""), { once: true });
  }
});

document.getElementById("refresh-btn").addEventListener("click", loadProgress);

// ---- Add subject ----

document.getElementById("add-subject-form").addEventListener("submit", async e => {
  e.preventDefault();
  const form = e.target;
  const name = document.getElementById("subject-name").value.trim();
  const hours = parseInt(document.getElementById("subject-hours").value, 10);
  const examDate = document.getElementById("subject-exam").value || null;
  const topics = document.getElementById("subject-topics").value
    .split("\n").map(t => t.trim()).filter(Boolean);

  const button = document.getElementById("add-subject-btn");
  const result = document.getElementById("add-result");
  button.disabled = true;
  result.textContent = "";

  try {
    await api("/progress/subject", {
      method: "POST",
      body: JSON.stringify({ name, total_hours: hours, topics, exam_date: examDate }),
    });
    result.className = "add-result success";
    result.textContent = `"${name}" added.`;
    form.reset();
    loadProgress();
  } catch (err) {
    result.className = "add-result error";
    result.textContent = `Couldn't add the subject: ${err.message}`;
  }
  button.disabled = false;
});

// ---- Backend URL setting ----

const apiInput = document.getElementById("api-base");
const keyInput = document.getElementById("access-key");
const settingsResult = document.getElementById("settings-result");

document.getElementById("settings-form").addEventListener("submit", async e => {
  e.preventDefault();
  let value = apiInput.value.trim().replace(/\/+$/, "") || DEFAULT_API_BASE;
  try {
    const url = new URL(value);
    if (!/^https?:$/.test(url.protocol)) throw new Error();
  } catch {
    settingsResult.className = "add-result error";
    settingsResult.textContent = "Enter a full http:// or https:// URL.";
    return;
  }
  apiBase = value;
  apiInput.value = value;
  accessKey = keyInput.value.trim();
  // The key stays on this device (storage.local), unlike the URL, which syncs.
  await chrome.storage.sync.set({ apiBase: value });
  await chrome.storage.local.set({ accessKey });
  let health;
  try {
    health = await api("/health");
  } catch {
    settingsResult.className = "add-result error";
    settingsResult.textContent = "Saved, but the backend didn't answer at that URL.";
    loadProgress();
    return;
  }
  try {
    await api("/progress");
    settingsResult.className = "add-result success";
    settingsResult.textContent = health.api_key_set
      ? "Saved. Backend is up."
      : "Saved. Backend is up, but GEMINI_API_KEY isn't set there.";
  } catch (err) {
    settingsResult.className = "add-result error";
    settingsResult.textContent = `Saved, but the backend refused the request: ${err.message}`;
  }
  loadProgress();
});

// ---- Backup ----

const backupResult = document.getElementById("backup-result");
const importFile = document.getElementById("import-file");

function showBackupResult(ok, text) {
  backupResult.className = `add-result ${ok ? "success" : "error"}`;
  backupResult.textContent = text;
}

document.getElementById("export-btn").addEventListener("click", async () => {
  try {
    const data = await api("/progress");
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const link = el("a", { href: URL.createObjectURL(blob), download: `vidya-progress-${new Date().toISOString().slice(0, 10)}.json` });
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    showBackupResult(true, `Exported ${data.subjects.length} subjects.`);
  } catch (err) {
    showBackupResult(false, `Export failed: ${err.message}`);
  }
});

document.getElementById("import-btn").addEventListener("click", () => importFile.click());

importFile.addEventListener("change", async () => {
  const file = importFile.files[0];
  importFile.value = "";
  if (!file) return;
  let data;
  try {
    data = JSON.parse(await file.text());
    if (!Array.isArray(data.subjects)) throw new Error();
  } catch {
    showBackupResult(false, "That file isn't a Vidya-OS export.");
    return;
  }
  if (!confirm(`Replace all your progress with the ${data.subjects.length} subjects in ${file.name}?`)) return;
  try {
    const result = await api("/progress", { method: "PUT", body: JSON.stringify(data) });
    showBackupResult(true, `Imported ${result.subjects} subjects.`);
    loadProgress();
  } catch (err) {
    showBackupResult(false, `Import failed: ${err.message}`);
  }
});

// ---- Ask AI ----

const questionInput = document.getElementById("question-input");
const answerBox = document.getElementById("answer-box");
const sendBtn = document.getElementById("send-btn");

// ---- Question history ----

const HISTORY_KEY = "askHistory"; // written by background.js
const CURRENT_KEY = "currentAsk";  // the latest question and its state
const historyList = document.getElementById("history-list");

async function loadHistory() {
  const { [HISTORY_KEY]: items = [] } = await chrome.storage.local.get(HISTORY_KEY);
  return items;
}

function videoLink(item) {
  return `https://www.youtube.com/watch?v=${encodeURIComponent(item.videoId)}&t=${item.seconds || 0}s`;
}

async function renderHistory() {
  const items = await loadHistory();
  if (!items.length) {
    historyList.replaceChildren(el("p", { class: "placeholder-hint", text: "Questions you ask are saved here with a link back to the moment in the video." }));
    return;
  }
  historyList.replaceChildren(...items.map((item, index) =>
    el("div", { class: "history-item" },
      el("div", { class: "history-top" },
        item.videoId
          ? el("a", { href: videoLink(item), class: "history-link", dataset: { index }, text: `▶ ${item.videoTitle} @ ${item.timestamp}` })
          : el("span", { class: "history-link", text: item.videoTitle }),
        el("button", { class: "t-btn", title: "Delete", dataset: { remove: index } }, "✕")),
      el("p", { class: "history-question", text: item.question }),
      el("p", { class: "history-answer", text: item.answer }))));
}

historyList.addEventListener("click", async e => {
  const link = e.target.closest("a.history-link");
  if (link) {
    e.preventDefault();
    chrome.tabs.create({ url: link.href });
    return;
  }
  const remove = e.target.closest("[data-remove]");
  if (remove) {
    const items = await loadHistory();
    items.splice(Number(remove.dataset.remove), 1);
    await chrome.storage.local.set({ [HISTORY_KEY]: items });
    renderHistory();
  }
});

// The saved questions as Markdown, one section per video with the questions
// in the order they come up in it, each linked to its moment.
function historyMarkdown(items) {
  const videos = new Map();
  for (const item of items) {
    const key = item.videoId || item.videoTitle;
    if (!videos.has(key)) videos.set(key, []);
    videos.get(key).push(item);
  }
  const md = text => String(text).replace(/[\[\]]/g, "\\$&");
  const lines = ["# Lecture notes", ""];
  for (const group of videos.values()) {
    const first = group[0];
    lines.push(first.videoId ? `## [${md(first.videoTitle)}](https://www.youtube.com/watch?v=${encodeURIComponent(first.videoId)})` : `## ${first.videoTitle}`, "");
    for (const item of [...group].sort((a, b) => (a.seconds || 0) - (b.seconds || 0))) {
      const at = item.videoId ? `[${item.timestamp}](${videoLink(item)})` : item.timestamp;
      lines.push(`**${at}** ${item.question}`, "", item.answer, "");
    }
  }
  return lines.join("\n");
}

document.getElementById("export-history-btn").addEventListener("click", async () => {
  const items = await loadHistory();
  if (!items.length) return;
  const blob = new Blob([historyMarkdown(items)], { type: "text/markdown" });
  const link = el("a", { href: URL.createObjectURL(blob), download: `vidya-notes-${new Date().toISOString().slice(0, 10)}.md` });
  link.click();
  URL.revokeObjectURL(link.href);
});

document.getElementById("clear-history-btn").addEventListener("click", async () => {
  if (!confirm("Delete all saved questions?")) return;
  await chrome.storage.local.remove(HISTORY_KEY);
  renderHistory();
});

async function getVideoContext(tab) {
  const context = { videoTitle: "YouTube Lecture", timestamp: "00:00", videoId: null, seconds: 0 };
  if (!tab?.url?.includes("youtube.com/watch")) return context;
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    if (result?.result) {
      context.videoTitle = result.result.videoTitle || context.videoTitle;
      context.timestamp = result.result.timestamp || context.timestamp;
      context.videoId = result.result.videoId || null;
      context.seconds = result.result.seconds || 0;
    }
  } catch { /* page not ready or not allowed; use defaults */ }
  return context;
}

const ASK_TIMEOUT_MS = 2 * 60 * 1000;

function renderCurrent(current) {
  if (!current) return;
  if (current.status === "pending" && Date.now() - current.startedAt > ASK_TIMEOUT_MS) {
    // the service worker was stopped before the answer came back
    current = { ...current, status: "error", message: "No answer arrived. Please ask again." };
  }
  sendBtn.disabled = current.status === "pending";
  if (current.status === "pending") {
    answerBox.className = "answer-box loading";
    answerBox.replaceChildren(el("div", { class: "spinner" }), el("span", { text: "Analyzing frame with Gemini..." }));
    return;
  }
  if (current.status === "error") {
    answerBox.className = "answer-box error";
    answerBox.replaceChildren(el("p", { text: current.message }));
    return;
  }
  const title = current.videoTitle || "";
  const shortTitle = title.length > 32 ? title.slice(0, 32) + "…" : title;
  answerBox.className = "answer-box success";
  answerBox.replaceChildren(
    el("div", { class: "answer-meta" },
      el("span", { class: "tag", text: shortTitle }),
      el("span", { class: "tag", text: `at ${current.timestamp}` }),
      !current.hasImage && el("span", { class: "tag", text: "no screenshot" })),
    el("p", { class: "history-question", text: current.question }),
    el("p", { class: "answer-text", text: current.answer }));
}

async function askQuestion() {
  const question = questionInput.value.trim();
  if (!question || sendBtn.disabled) return;
  sendBtn.disabled = true;

  // The screenshot has to be taken here: activeTab only covers the popup.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const context = await getVideoContext(tab);
  let image = "";
  try {
    image = await chrome.tabs.captureVisibleTab(null, { format: "jpeg", quality: 50 });
  } catch { /* e.g. chrome:// pages can't be captured; ask without a screenshot */ }

  questionInput.value = "";
  // background.js does the request and stores the result, so the answer is
  // kept even if the popup is closed while waiting.
  chrome.runtime.sendMessage({ type: "ask", payload: { ...context, question, image } });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes[CURRENT_KEY]) renderCurrent(changes[CURRENT_KEY].newValue);
  if (changes[HISTORY_KEY]) renderHistory();
});

sendBtn.addEventListener("click", askQuestion);
questionInput.addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); askQuestion(); }
});

// ---- Init ----

renderHistory();
chrome.storage.local.get(CURRENT_KEY).then(({ [CURRENT_KEY]: current }) => renderCurrent(current));

Promise.all([
  chrome.storage.sync.get({ apiBase: DEFAULT_API_BASE }),
  chrome.storage.local.get({ accessKey: "" }),
]).then(([{ apiBase: saved }, { accessKey: key }]) => {
  apiBase = saved;
  apiInput.value = saved;
  accessKey = key;
  keyInput.value = key;
  loadProgress();
});

// Focus mode: focus.js on YouTube pages watches this setting and applies it at once.
const focusToggle = document.getElementById("focus-mode");
chrome.storage.local.get("focusMode").then(({ focusMode }) => { focusToggle.checked = !!focusMode; });
focusToggle.addEventListener("change", () => chrome.storage.local.set({ focusMode: focusToggle.checked }));
