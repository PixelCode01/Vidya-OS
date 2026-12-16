import base64
import binascii
import json
import os
from pathlib import Path
from typing import List
from uuid import uuid4

from fastapi import FastAPI, HTTPException
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from mangum import Mangum
from pydantic import BaseModel, Field

from google import genai
from google.genai import types

app = FastAPI(title="Vidya-OS Backend")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

SEED_PATH = Path(__file__).parent / "mock_syllabus.json"
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.6-flash")


def _default_store() -> Path:
    # On Lambda the code directory is read-only, so writing back to
    # mock_syllabus.json failed on every update. /tmp is the writable spot.
    if os.getenv("AWS_LAMBDA_FUNCTION_NAME"):
        return Path("/tmp/syllabus.json")
    return SEED_PATH


SYLLABUS_PATH = Path(os.getenv("SYLLABUS_PATH") or _default_store())

# Load syllabus into memory at startup so updates are instant
# and we don't hammer the disk on every request.
with open(SYLLABUS_PATH if SYLLABUS_PATH.exists() else SEED_PATH) as f:
    _syllabus: dict = json.load(f)


def save_syllabus():
    # Write to a temp file first so a crash mid-write can't leave broken JSON.
    tmp_path = SYLLABUS_PATH.with_suffix(".tmp")
    with open(tmp_path, "w") as f:
        json.dump(_syllabus, f, indent=2)
    os.replace(tmp_path, SYLLABUS_PATH)


def find_subject(subject_id: str) -> dict:
    subject = next((s for s in _syllabus["subjects"] if s["id"] == subject_id), None)
    if not subject:
        raise HTTPException(404, "Subject not found")
    return subject


def recalc_hours(subject: dict) -> None:
    """Each topic counts as an equal share of the subject's hours."""
    topics = subject["topics"]
    done = sum(1 for t in topics if t["status"] == "completed")
    subject["completed_hours"] = round(done / len(topics) * subject["total_hours"]) if topics else 0


def build_summary(subject: dict) -> dict:
    total = subject["total_hours"]
    done = subject["completed_hours"]
    pct = round((done / total) * 100) if total else 0

    # Show what's being studied now, else the next topic not started.
    # It used to say "All done!" whenever nothing was marked in progress.
    in_progress = [t["name"] for t in subject["topics"] if t["status"] == "in_progress"]
    not_started = [t["name"] for t in subject["topics"] if t["status"] == "not_started"]
    if in_progress:
        current_topic = in_progress[0]
    elif not_started:
        current_topic = f"Next: {not_started[0]}"
    elif subject["topics"]:
        current_topic = "All done!"
    else:
        current_topic = "No topics yet"

    return {
        "id": subject["id"],
        "name": subject["name"],
        "percent": pct,
        "completed_hours": done,
        "total_hours": total,
        "remaining_hours": total - done,
        "current_topic": current_topic,
        "topics": subject["topics"],
    }


def get_gemini_client():
    api_key = os.getenv("GEMINI_API_KEY", "")
    if not api_key:
        return None
    return genai.Client(api_key=api_key)


# ---- Schemas ----

class AskRequest(BaseModel):
    video_title: str = Field(default="", max_length=300)
    timestamp: str = Field(default="", max_length=20)
    user_question: str = Field(min_length=1, max_length=2000)
    image: str = ""  # data URL or base64 JPEG; may be empty if capture failed

class TopicUpdate(BaseModel):
    subject_id: str
    topic_name: str
    status: str  # checked in the handler so the error lists the valid values

class NewTopic(BaseModel):
    name: str = Field(min_length=1)

class NewSubject(BaseModel):
    name: str = Field(min_length=1)
    total_hours: int = Field(gt=0)
    topics: List[str]  # list of topic names to seed the subject with


# ---- Progress endpoints ----

@app.get("/progress")
async def get_progress():
    return {
        "student": _syllabus["student"],
        "branch": _syllabus["branch"],
        "semester": _syllabus["semester"],
        "subjects": [build_summary(s) for s in _syllabus["subjects"]],
    }


@app.patch("/progress/topic")
async def update_topic(req: TopicUpdate):
    """Mark a topic as completed / in_progress / not_started."""
    valid = {"completed", "in_progress", "not_started"}
    if req.status not in valid:
        raise HTTPException(400, f"status must be one of {valid}")

    subject = find_subject(req.subject_id)

    topic = next((t for t in subject["topics"] if t["name"] == req.topic_name), None)
    if not topic:
        raise HTTPException(404, "Topic not found")

    old_status = topic["status"]
    topic["status"] = req.status

    recalc_hours(subject)

    save_syllabus()
    return {"ok": True, "old_status": old_status, "new_status": req.status, "subject": build_summary(subject)}


@app.post("/progress/topic")
async def add_topic(subject_id: str, req: NewTopic):
    """Add a new topic to an existing subject."""
    subject = find_subject(subject_id)
    name = req.name.strip()
    if not name:
        raise HTTPException(422, "Topic name can't be blank")

    if any(t["name"] == name for t in subject["topics"]):
        raise HTTPException(409, "Topic already exists")

    subject["topics"].append({"name": name, "status": "not_started"})
    recalc_hours(subject)  # a new topic lowers the completed share
    save_syllabus()
    return {"ok": True, "subject": build_summary(subject)}


@app.delete("/progress/topic")
async def delete_topic(subject_id: str, topic_name: str):
    """Remove a topic from a subject."""
    subject = find_subject(subject_id)
    before = len(subject["topics"])
    subject["topics"] = [t for t in subject["topics"] if t["name"] != topic_name]
    if len(subject["topics"]) == before:
        raise HTTPException(404, "Topic not found")
    recalc_hours(subject)
    save_syllabus()
    return {"ok": True, "subject": build_summary(subject)}


@app.post("/progress/subject")
async def add_subject(req: NewSubject):
    """Add a completely new subject to the syllabus."""
    name = req.name.strip()
    if not name:
        raise HTTPException(422, "Subject name can't be blank")
    slug = "".join(c if c.isalnum() else "_" for c in name.lower())[:12]
    subject_id = f"{slug}_{uuid4().hex[:4]}"

    # Drop blank lines and repeated topic names, keeping the first occurrence.
    topic_names = list(dict.fromkeys(t.strip() for t in req.topics if t.strip()))

    new_subject = {
        "id": subject_id,
        "name": name,
        "total_hours": req.total_hours,
        "completed_hours": 0,
        "topics": [{"name": t, "status": "not_started"} for t in topic_names],
    }

    _syllabus["subjects"].append(new_subject)
    save_syllabus()
    return {"ok": True, "subject": build_summary(new_subject)}


@app.delete("/progress/subject/{subject_id}")
async def delete_subject(subject_id: str):
    """Remove a subject from the syllabus."""
    before = len(_syllabus["subjects"])
    _syllabus["subjects"] = [s for s in _syllabus["subjects"] if s["id"] != subject_id]
    if len(_syllabus["subjects"]) == before:
        raise HTTPException(404, "Subject not found")
    save_syllabus()
    return {"ok": True}


# ---- Ask endpoint ----

@app.post("/ask")
async def ask_question(req: AskRequest):
    client = get_gemini_client()
    if client is None:
        return JSONResponse(
            status_code=503,
            content={"answer": "GEMINI_API_KEY not set. Export it and restart the server."},
        )

    image_data = req.image.split(",", 1)[1] if "," in req.image else req.image
    try:
        raw_bytes = base64.b64decode(image_data, validate=True)
    except (binascii.Error, ValueError):
        raise HTTPException(400, "image must be base64 or a data URL")

    text_prompt = (
        "You are Vidya-OS, an expert tutor for Indian engineering students. "
        f"The student is watching '{req.video_title or 'a lecture'}' at timestamp {req.timestamp or 'unknown'}. "
        + ("Look at this lecture screenshot and answer" if raw_bytes else "Answer")
        + " their question in 2-3 short sentences, relating it to B.Tech syllabus topics where possible.\n\n"
        f"Question: {req.user_question}"
    )

    contents = [types.Part.from_text(text=text_prompt)]
    if raw_bytes:
        contents.append(types.Part.from_bytes(data=raw_bytes, mime_type="image/jpeg"))

    try:
        # the async client, so one slow answer doesn't hold up every other request
        response = await client.aio.models.generate_content(model=GEMINI_MODEL, contents=contents)
        answer = response.text.strip() if response.text else "No response from model."
    except Exception as exc:
        print(f"[Gemini error] {exc}")
        return JSONResponse(status_code=502, content={"answer": "Error analyzing frame, please try again."})

    return {"answer": answer}


@app.get("/health")
async def health():
    key_set = bool(os.getenv("GEMINI_API_KEY"))
    return {"status": "ok", "model": GEMINI_MODEL, "api_key_set": key_set}


handler = Mangum(app, lifespan="off")
