const DEFAULT_API_BASE = "http://127.0.0.1:3000";
let apiBase = DEFAULT_API_BASE;

const progressContainer = document.getElementById("progress-container");
const expanded = new Set(); // subject ids whose topic list is open

// ---- Helpers ----

// Build an element. Strings always go in as text, never as HTML: topic names,
// video titles and model answers are not trusted markup.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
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
  const res = await fetch(apiBase + path, {
    ...options,
    headers: options.body ? { "Content-Type": "application/json" } : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty or non-JSON body */ }
  if (!res.ok) {
    const message = (data && (data.detail || data.answer)) || `Request failed (${res.status})`;
    throw new Error(typeof message === "string" ? message : "Invalid request");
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
        el("span", { class: "expand-hint", text: open ? "↑ hide" : "↓ topics" }))),
    el("div", { class: `topic-list${open ? "" : " hidden"}` },
      subject.topics.map(topic => topicRow(subject, topic)),
      el("form", { class: "add-topic-row", dataset: { action: "add-topic" } },
        el("input", { type: "text", class: "add-topic-input", placeholder: "New topic...", maxlength: "200" }),
        el("button", { type: "submit", class: "t-btn add-topic-btn", title: "Add topic" }, "+")),
      el("button", { class: "delete-subject-btn", dataset: { action: "delete-subject" } }, "Delete subject")));
}

function showProgressError(message) {
  progressContainer.replaceChildren(
    el("div", { class: "error-state" },
      el("span", { class: "error-icon", text: "⚡" }),
      el("p", null, message)));
}

async function loadProgress() {
  progressContainer.replaceChildren(spinner());
  try {
    const data = await api("/progress");
    if (!data.subjects.length) {
      progressContainer.replaceChildren(
        el("p", { class: "placeholder-hint", text: "No subjects yet. Add one from the + Add tab." }));
      return;
    }
    progressContainer.replaceChildren(...data.subjects.map(subjectCard));
  } catch {
    showProgressError(el("span", null,
      `Can't reach the backend at ${apiBase}. Start it with `,
      el("code", { text: "uvicorn main:app --port 3000" }),
      " or change the URL in the + Add tab."));
  }
}

function replaceCard(subject) {
  const old = progressContainer.querySelector(`[data-subject-id="${CSS.escape(subject.id)}"]`);
  const card = subjectCard(subject);
  if (old) old.replaceWith(card); else progressContainer.append(card);
}

// One delegated handler for every card, including ones added later.
progressContainer.addEventListener("click", async e => {
  const target = e.target.closest("[data-action]");
  if (!target || target.dataset.action === "add-topic") return;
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
  const topics = document.getElementById("subject-topics").value
    .split("\n").map(t => t.trim()).filter(Boolean);

  const button = document.getElementById("add-subject-btn");
  const result = document.getElementById("add-result");
  button.disabled = true;
  result.textContent = "";

  try {
    await api("/progress/subject", {
      method: "POST",
      body: JSON.stringify({ name, total_hours: hours, topics }),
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
  await chrome.storage.sync.set({ apiBase: value });
  try {
    const health = await api("/health");
    settingsResult.className = "add-result success";
    settingsResult.textContent = health.api_key_set
      ? "Saved. Backend is up."
      : "Saved. Backend is up, but GEMINI_API_KEY isn't set there.";
  } catch {
    settingsResult.className = "add-result error";
    settingsResult.textContent = "Saved, but the backend didn't answer at that URL.";
  }
  loadProgress();
});

// ---- Ask AI ----

const questionInput = document.getElementById("question-input");
const answerBox = document.getElementById("answer-box");
const sendBtn = document.getElementById("send-btn");

// ---- Question history ----

const HISTORY_KEY = "askHistory";
const HISTORY_LIMIT = 100;
const historyList = document.getElementById("history-list");

async function loadHistory() {
  const { [HISTORY_KEY]: items = [] } = await chrome.storage.local.get(HISTORY_KEY);
  return items;
}

async function saveHistoryItem(item) {
  const items = await loadHistory();
  items.unshift(item);
  await chrome.storage.local.set({ [HISTORY_KEY]: items.slice(0, HISTORY_LIMIT) });
  renderHistory();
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

async function askQuestion() {
  const question = questionInput.value.trim();
  if (!question) return;

  answerBox.className = "answer-box loading";
  answerBox.replaceChildren(el("div", { class: "spinner" }), el("span", { text: "Analyzing frame with Gemini..." }));
  sendBtn.disabled = true;

  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const { videoTitle, timestamp, videoId, seconds } = await getVideoContext(tab);

    let image = "";
    try {
      image = await chrome.tabs.captureVisibleTab(null, { format: "jpeg", quality: 50 });
    } catch { /* e.g. chrome:// pages can't be captured; ask without a screenshot */ }

    const data = await api("/ask", {
      method: "POST",
      body: JSON.stringify({ video_title: videoTitle, timestamp, user_question: question, image }),
    });

    const shortTitle = videoTitle.length > 32 ? videoTitle.slice(0, 32) + "…" : videoTitle;
    answerBox.className = "answer-box success";
    answerBox.replaceChildren(
      el("div", { class: "answer-meta" },
        el("span", { class: "tag", text: `📺 ${shortTitle}` }),
        el("span", { class: "tag", text: `⏱ ${timestamp}` }),
        !image && el("span", { class: "tag", text: "no screenshot" }),
        el("span", { class: "tag gemini-tag", text: "✦ Gemini" })),
      el("p", { class: "answer-text", text: data.answer }));
    questionInput.value = "";
    await saveHistoryItem({ videoTitle, videoId, seconds, timestamp, question, answer: data.answer, at: Date.now() });
  } catch (err) {
    answerBox.className = "answer-box error";
    const message = err instanceof TypeError ? `Could not reach the backend at ${apiBase}.` : err.message;
    answerBox.replaceChildren(el("p", { text: message }));
  }

  sendBtn.disabled = false;
}

sendBtn.addEventListener("click", askQuestion);
questionInput.addEventListener("keydown", e => {
  if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); askQuestion(); }
});

// ---- Init ----

renderHistory();

chrome.storage.sync.get({ apiBase: DEFAULT_API_BASE }).then(({ apiBase: saved }) => {
  apiBase = saved;
  apiInput.value = saved;
  loadProgress();
});
