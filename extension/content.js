// content.js - runs inside the YouTube page.
// popup.js calls this via chrome.scripting.executeScript
// and gets back the current video title and timestamp.

function getVideoContext() {
  const video = document.querySelector("video");
  const rawSeconds = video ? Math.floor(video.currentTime) : 0;
  const hours = Math.floor(rawSeconds / 3600);
  const minutes = Math.floor((rawSeconds % 3600) / 60);
  const seconds = rawSeconds % 60;
  const pad = n => String(n).padStart(2, "0");
  // Long lectures read 1:05:30, not 65:30.
  const timestamp = hours ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${pad(minutes)}:${pad(seconds)}`;

  return {
    // YouTube puts the unread notification count in front: "(3) Title - YouTube".
    videoTitle: document.title.replace(/^\(\d+\+?\)\s*/, "").replace(/ - YouTube$/, "").trim(),
    videoId: new URLSearchParams(location.search).get("v"),
    seconds: rawSeconds,
    timestamp,
  };
}

// executeScript runs this file and returns the last expression value.
getVideoContext();
