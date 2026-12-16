import base64
import binascii
import hmac
import math
import os
from datetime import date, datetime, timezone
from pathlib import Path
from typing import List, Literal, Optional
from uuid import uuid4

from fastapi import Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from fastapi.middleware.cors import CORSMiddleware
from mangum import Mangum
from pydantic import BaseModel, Field

from store import Conflict, make_store

from google import genai
from google.genai import types

def check_access_key(request: Request):
    """With VIDYA_ACCESS_KEY set, every request but /health needs it in the
    X-Access-Key header. A deployed backend is a public URL: without this,
    anyone who found it could change the progress or spend the Gemini quota."""
    expected = os.getenv("VIDYA_ACCESS_KEY")
    if not expected or request.url.path == "/health" or request.method == "OPTIONS":
        return
    given = request.headers.get("x-access-key", "")
    if not hmac.compare_digest(given.encode(), expected.encode()):
        raise HTTPException(401, "Wrong or missing access key. Set it in the extension's + Add tab.")


app = FastAPI(title="Vidya-OS Backend", dependencies=[Depends(check_access_key)])

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

SEED_PATH = Path(__file__).parent / "mock_syllabus.json"
GEMINI_MODEL = os.getenv("GEMINI_MODEL", "gemini-3.6-flash")


store = make_store(SEED_PATH)

# The syllabus for the request being handled. It is loaded fresh for every
# /progress request: with DynamoDB several Lambda instances share the data,
# so a copy cached at startup would go stale.
_syllabus: dict = {}
_version = None


def load_syllabus():
    global _syllabus, _version
    _syllabus, _version = store.load()


def save_syllabus():
    global _version
    store.save(_syllabus, _version)
    if _version is not None:
        _version += 1


def find_subject(subject_id: str) -> dict:
    subject = next((s for s in _syllabus["subjects"] if s["id"] == subject_id), None)
    if not subject:
        raise HTTPException(404, "Subject not found")
    return subject


def new_subject_slug(name: str) -> str:
    return "".join(c if c.isalnum() else "_" for c in name.lower())[:12]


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

    remaining = total - done
    exam = subject.get("exam_date")
    days_left = hours_per_week = None
    if exam:
        days_left = (date.fromisoformat(exam) - date.today()).days
        if days_left > 0 and remaining > 0:
            # Spread what's left evenly over the days until the exam.
            hours_per_week = math.ceil(remaining / days_left * 7 * 10) / 10

    return {
        "id": subject["id"],
        "name": subject["name"],
        "exam_date": exam,
        "days_left": days_left,
        "hours_per_week": hours_per_week,
        "percent": pct,
        "completed_hours": done,
        "total_hours": total,
        "remaining_hours": remaining,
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
    # data URL or base64 JPEG; may be empty if capture failed. About 5 MB of
    # image at most, which also keeps it under API Gateway's 6 MB limit.
    image: str = Field(default="", max_length=7_000_000)

# Limits keep the whole syllabus well under DynamoDB's 400 KB item size,
# since it is stored as a single item.
MAX_NAME = 200
MAX_TOPICS = 200

class TopicUpdate(BaseModel):
    subject_id: str = Field(max_length=100)
    topic_name: str = Field(max_length=MAX_NAME)
    status: str  # checked in the handler so the error lists the valid values

class NewTopic(BaseModel):
    name: str = Field(min_length=1, max_length=MAX_NAME)

class NewSubject(BaseModel):
    name: str = Field(min_length=1, max_length=MAX_NAME)
    total_hours: int = Field(gt=0, le=10000)
    topics: List[str] = Field(max_length=MAX_TOPICS)  # topic names to seed the subject with
    exam_date: Optional[date] = None

class SubjectUpdate(BaseModel):
    exam_date: Optional[date] = None  # null clears it

# A whole syllabus, as GET /progress returns it, for restoring a backup or
# moving progress between backends. Computed fields like percent are ignored.
class ImportTopic(BaseModel):
    name: str = Field(min_length=1, max_length=MAX_NAME)
    status: Literal["completed", "in_progress", "not_started"] = "not_started"
    completed_at: Optional[datetime] = None

class ImportSubject(BaseModel):
    id: Optional[str] = Field(default=None, max_length=100)
    name: str = Field(min_length=1, max_length=MAX_NAME)
    total_hours: int = Field(gt=0, le=10000)
    exam_date: Optional[date] = None
    topics: List[ImportTopic] = Field(default=[], max_length=MAX_TOPICS)

class SyllabusImport(BaseModel):
    student: str = Field(default="", max_length=MAX_NAME)
    branch: str = Field(default="", max_length=MAX_NAME)
    semester: Optional[int] = Field(default=None, ge=1, le=20)
    subjects: List[ImportSubject] = Field(max_length=50)


# ---- Progress endpoints ----

@app.middleware("http")
async def fresh_syllabus(request: Request, call_next):
    if request.url.path.startswith("/progress"):
        load_syllabus()
    return await call_next(request)


@app.exception_handler(Conflict)
async def on_conflict(request: Request, exc: Conflict):
    return JSONResponse(status_code=409, content={"detail": "The syllabus was changed by another request. Reload and try again."})


@app.get("/progress")
async def get_progress():
    return {
        "student": _syllabus["student"],
        "branch": _syllabus["branch"],
        "semester": _syllabus["semester"],
        "subjects": [build_summary(s) for s in _syllabus["subjects"]],
    }


@app.put("/progress")
async def replace_progress(req: SyllabusImport):
    """Replace the whole syllabus, e.g. with a file saved from GET /progress."""
    global _syllabus
    subjects, seen = [], set()
    for sub in req.subjects:
        subject_id = sub.id
        if not subject_id or subject_id in seen:
            subject_id = f"{new_subject_slug(sub.name)}_{uuid4().hex[:4]}"
        seen.add(subject_id)
        topics = {}  # repeated names keep the first one
        for t in sub.topics:
            if t.name.strip() and t.name.strip() not in topics:
                topic = {"name": t.name.strip(), "status": t.status}
                if t.status == "completed" and t.completed_at:
                    stamp = t.completed_at if t.completed_at.tzinfo else t.completed_at.replace(tzinfo=timezone.utc)
                    topic["completed_at"] = stamp.astimezone(timezone.utc).isoformat(timespec="seconds")
                topics[topic["name"]] = topic
        subject = {
            "id": subject_id,
            "name": sub.name.strip(),
            "total_hours": sub.total_hours,
            "completed_hours": 0,
            "topics": list(topics.values()),
        }
        if sub.exam_date:
            subject["exam_date"] = sub.exam_date.isoformat()
        recalc_hours(subject)
        subjects.append(subject)

    _syllabus = {
        "student": req.student or _syllabus.get("student", ""),
        "branch": req.branch or _syllabus.get("branch", ""),
        "semester": req.semester or _syllabus.get("semester"),
        "subjects": subjects,
    }
    save_syllabus()
    return {"ok": True, "subjects": len(subjects)}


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
    # When it was finished, for the streak and weekly count in the popup.
    if req.status == "completed":
        if old_status != "completed" or "completed_at" not in topic:
            topic["completed_at"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
    else:
        topic.pop("completed_at", None)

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
    if len(subject["topics"]) >= MAX_TOPICS:
        raise HTTPException(422, f"A subject can have at most {MAX_TOPICS} topics")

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
    subject_id = f"{new_subject_slug(name)}_{uuid4().hex[:4]}"

    # Drop blank lines and repeated topic names, keeping the first occurrence.
    topic_names = list(dict.fromkeys(t.strip() for t in req.topics if t.strip()))
    if any(len(t) > MAX_NAME for t in topic_names):
        raise HTTPException(422, f"Topic names can be at most {MAX_NAME} characters")

    new_subject = {
        "id": subject_id,
        "name": name,
        "total_hours": req.total_hours,
        "completed_hours": 0,
        "topics": [{"name": t, "status": "not_started"} for t in topic_names],
    }
    if req.exam_date:
        new_subject["exam_date"] = req.exam_date.isoformat()

    _syllabus["subjects"].append(new_subject)
    save_syllabus()
    return {"ok": True, "subject": build_summary(new_subject)}


@app.patch("/progress/subject/{subject_id}")
async def update_subject(subject_id: str, req: SubjectUpdate):
    """Set or clear a subject's exam date."""
    subject = find_subject(subject_id)
    if req.exam_date:
        subject["exam_date"] = req.exam_date.isoformat()
    else:
        subject.pop("exam_date", None)
    save_syllabus()
    return {"ok": True, "subject": build_summary(subject)}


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

    mime_type = "image/jpeg"
    image_data = req.image
    if "," in req.image:
        header, image_data = req.image.split(",", 1)
        # The popup sends JPEG, but a PNG or WebP data URL shouldn't be labelled as one.
        declared = header.removeprefix("data:").split(";")[0]
        if declared not in {"image/jpeg", "image/png", "image/webp"}:
            raise HTTPException(400, "image must be JPEG, PNG or WebP")
        mime_type = declared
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
        contents.append(types.Part.from_bytes(data=raw_bytes, mime_type=mime_type))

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
    return {"status": "ok", "model": GEMINI_MODEL, "api_key_set": key_set, "storage": store.name,
            "access_key_required": bool(os.getenv("VIDYA_ACCESS_KEY"))}


handler = Mangum(app, lifespan="off")
