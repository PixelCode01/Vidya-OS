# Vidya-OS

A Chrome extension for engineering students who learn from YouTube. It tracks progress through your semester syllabus, and while you watch a lecture you can ask Gemini a question about what's on screen. The extension sends a screenshot of the frame and the timestamp along with the question, so you don't have to describe the slide.

Built for the AWS Bharat Builds hackathon.

**[Project page](https://pixelcode01.github.io/Vidya-OS/)**: a video of the installed extension, and the real popup to try in your browser (progress tracking works there, saved in your browser). Asking about a lecture needs the installed extension and the backend.

![Marking topics done, setting an exam date, adding a subject and turning on focus mode](docs/demo.gif)

![Ask AI and Progress tabs](docs/popup.png)

## Features

- Progress bar per subject, with topics you can mark done, in progress or not started
- Add and remove subjects and topics from the popup
- Optional exam date per subject: the card counts down the days and shows how many hours a week the rest of the subject needs
- Ask about the current lecture frame and get a short answer from Gemini
- Saved questions with links back to the exact moment in the video
- Earlier questions can be saved as Markdown notes, grouped by video with a link to each moment
- Focus mode (in the + Add tab): hides YouTube's recommendations, comments, Shorts and end-screen cards while you study
- A streak line over the subjects: days in a row with a topic finished, and topics done in the last 7 days
- Export progress to a JSON file and import it again, e.g. to move from the local backend to the deployed one
- Runs locally; the backend can also be deployed to AWS Lambda

## How it's built

- **Backend:** FastAPI in `backend/main.py`. The syllabus is a JSON file locally and a DynamoDB item when deployed (`backend/store.py`)
- **AI:** Gemini through the `google-genai` SDK
- **AWS:** the app is wrapped with Mangum, and `backend/template.yaml` is an AWS SAM template, so the same code runs with `uvicorn`, `sam local start-api` or on Lambda behind API Gateway
- **Extension:** Manifest V3, plain JavaScript (`extension/`)

## Setup

You need Python 3.11+, Chrome, and a Gemini API key from [AI Studio](https://aistudio.google.com/app/apikey).

```bash
git clone https://github.com/PixelCode01/Vidya-OS.git
cd Vidya-OS/backend
python -m venv .venv
source .venv/bin/activate        # Windows: .venv\Scripts\activate
pip install -r requirements.txt
GEMINI_API_KEY="your-key" uvicorn main:app --port 3000
```

With the AWS SAM CLI and Docker installed, `sam local start-api --parameter-overrides GeminiApiKey=your-key` works too and also listens on port 3000.

Then load the extension:

1. Open `chrome://extensions` and turn on Developer mode
2. Click **Load unpacked** and pick the `extension/` folder

## Using it

**Progress:** click a subject to see its topics. ✓ marks a topic done, ▶ in progress, ↺ resets it, 🔍 searches YouTube for lectures on it and ✕ removes it. You can add topics at the bottom of the list, set the exam date or delete the subject.

**+ Add:** create a subject with a name, total hours, topics (one per line) and an optional exam date. This tab also has the backend URL setting, used when the backend isn't on `http://127.0.0.1:3000`. Saving it checks the connection and tells you if the server has no Gemini key.

**Ask AI:** pause a YouTube lecture, type a question and press Enter. If the page can't be captured, the question is sent without a screenshot. The request runs in the extension's background worker, so you can close the popup while you wait; the answer is there when you open it again. Every question and answer is saved under **Earlier questions** with a link that reopens the video at that moment, so they work as notes. They're kept in the browser (up to 100) and can be deleted one by one or cleared.

Hours are split evenly across topics, so finishing 3 of 6 topics in a 40-hour subject shows 20 hours done. To pre-fill your subjects, edit `backend/mock_syllabus.json` (topic status is `completed`, `in_progress` or `not_started`) and restart the server.

## Deploying to AWS

1. Run `sam deploy --guided` in `backend/`. It asks for `GeminiApiKey`, an `AccessKey` of at least 16 characters (both hidden in the console) and optionally `GeminiModel`
2. Copy the `VidyaOSApi` URL from the stack outputs into **Backend URL** in the extension's + Add tab, and the `AccessKey` you chose into the access key box below it

The stack also creates a DynamoDB table for the syllabus, so progress survives new Lambda instances and every instance sees the same data. Each save checks a version number; if two requests change the syllabus at once, the later one gets a 409 and the extension asks you to try again.

## Settings

| Variable | What it does |
| --- | --- |
| `GEMINI_API_KEY` | needed for the Ask feature |
| `GEMINI_MODEL` | Gemini model to use (default `gemini-3.6-flash`) |
| `SYLLABUS_TABLE` | DynamoDB table for progress; the SAM template sets it |
| `SYLLABUS_PATH` | JSON file for progress when there is no table (default `backend/mock_syllabus.json`) |
| `VIDYA_ACCESS_KEY` | if set, every request except `/health` needs it in the `X-Access-Key` header. The SAM template always sets it, since a deployed API URL is public |

## Tests

```bash
cd backend
pip install -r requirements.txt httpx pytest
pytest
```

The tests cover the progress API and `/ask`, with Gemini replaced by a fake client so no key is needed.

## Known issues

- `sam local start-api` needs Docker running.

## License

MIT, see [LICENSE](LICENSE).
