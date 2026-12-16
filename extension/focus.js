// focus.js - runs on every YouTube page. With focus mode on (a switch in the
// popup), it hides recommendations, comments, Shorts and end-screen cards so a
// lecture is the only thing on the page.

const FOCUS_CSS = `
  html.vidya-focus #secondary #related,
  html.vidya-focus ytd-watch-next-secondary-results-renderer,
  html.vidya-focus #comments,
  html.vidya-focus ytd-reel-shelf-renderer,
  html.vidya-focus ytd-rich-shelf-renderer[is-shorts],
  html.vidya-focus .ytp-endscreen-content,
  html.vidya-focus .ytp-ce-element,
  html.vidya-focus ytd-browse[page-subtype="home"] #contents { display: none !important; }
`;

function applyFocus(on) {
  document.documentElement.classList.toggle("vidya-focus", !!on);
}

if (!document.getElementById("vidya-focus-style")) {
  const style = document.createElement("style");
  style.id = "vidya-focus-style";
  style.textContent = FOCUS_CSS;
  (document.head || document.documentElement).append(style);
}

chrome.storage.local.get("focusMode").then(({ focusMode }) => applyFocus(focusMode));
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && "focusMode" in changes) applyFocus(changes.focusMode.newValue);
});
