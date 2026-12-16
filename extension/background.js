// Sends questions to the backend. The request runs here rather than in the
// popup so that closing the popup doesn't throw the answer away: the result
// is written to storage, and the popup shows it the next time it opens.

const DEFAULT_API_BASE = "http://127.0.0.1:3000";
const HISTORY_KEY = "askHistory";
const HISTORY_LIMIT = 100;
const CURRENT_KEY = "currentAsk";

async function saveHistoryItem(item) {
  const { [HISTORY_KEY]: items = [] } = await chrome.storage.local.get(HISTORY_KEY);
  items.unshift(item);
  await chrome.storage.local.set({ [HISTORY_KEY]: items.slice(0, HISTORY_LIMIT) });
}

async function ask({ question, videoTitle, videoId, seconds, timestamp, image }) {
  const { apiBase } = await chrome.storage.sync.get({ apiBase: DEFAULT_API_BASE });
  const { accessKey } = await chrome.storage.local.get({ accessKey: "" });
  const meta = { question, videoTitle, timestamp, hasImage: Boolean(image), startedAt: Date.now() };
  await chrome.storage.local.set({ [CURRENT_KEY]: { ...meta, status: "pending" } });

  try {
    let res;
    try {
      res = await fetch(apiBase + "/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(accessKey ? { "X-Access-Key": accessKey } : {}) },
        body: JSON.stringify({ video_title: videoTitle, timestamp, user_question: question, image }),
      });
    } catch {
      throw new Error(`Could not reach the backend at ${apiBase}.`);
    }
    let data = null;
    try { data = await res.json(); } catch { /* empty or non-JSON body */ }
    if (!res.ok) {
      const message = (data && (data.detail || data.answer)) || `Request failed (${res.status})`;
      throw new Error(typeof message === "string" ? message : "Invalid request");
    }

    await saveHistoryItem({ videoTitle, videoId, seconds, timestamp, question, answer: data.answer, at: Date.now() });
    await chrome.storage.local.set({ [CURRENT_KEY]: { ...meta, status: "done", answer: data.answer } });
  } catch (err) {
    await chrome.storage.local.set({ [CURRENT_KEY]: { ...meta, status: "error", message: err.message } });
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type !== "ask") return false;
  ask(message.payload).finally(() => sendResponse({ ok: true }));
  return true; // keeps the service worker alive until the answer is stored
});
