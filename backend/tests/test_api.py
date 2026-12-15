import importlib
import json
import os
import shutil
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))


@pytest.fixture
def client(tmp_path, monkeypatch):
    store = tmp_path / "syllabus.json"
    shutil.copy(BACKEND / "mock_syllabus.json", store)
    monkeypatch.setenv("SYLLABUS_PATH", str(store))
    monkeypatch.delenv("GEMINI_API_KEY", raising=False)
    import main
    importlib.reload(main)
    return TestClient(main.app)


def first_subject(client):
    return client.get("/progress").json()["subjects"][0]


def test_progress_lists_subjects(client):
    data = client.get("/progress").json()
    assert data["subjects"]
    assert {"percent", "remaining_hours", "current_topic"} <= set(data["subjects"][0])


def test_completing_every_topic_gives_100_percent(client):
    subject = first_subject(client)
    for topic in subject["topics"]:
        client.patch("/progress/topic", json={"subject_id": subject["id"], "topic_name": topic["name"], "status": "completed"})
    assert first_subject(client)["percent"] == 100


def test_adding_a_topic_updates_percent(client):
    subject = first_subject(client)
    for topic in subject["topics"]:
        client.patch("/progress/topic", json={"subject_id": subject["id"], "topic_name": topic["name"], "status": "completed"})
    client.post(f"/progress/topic?subject_id={subject['id']}", json={"name": "Brand new topic"})
    assert first_subject(client)["percent"] < 100


def test_changes_are_saved_to_the_store(client, tmp_path):
    client.post("/progress/subject", json={"name": "Compilers", "total_hours": 40, "topics": ["Lexing"]})
    saved = json.loads((tmp_path / "syllabus.json").read_text())
    assert any(s["name"] == "Compilers" for s in saved["subjects"])


def test_validation(client):
    subject = first_subject(client)
    bad_status = {"subject_id": subject["id"], "topic_name": subject["topics"][0]["name"], "status": "done"}
    assert client.patch("/progress/topic", json=bad_status).status_code == 400
    assert client.post("/progress/subject", json={"name": "X", "total_hours": 0, "topics": []}).status_code == 422
    assert client.delete("/progress/subject/nope").status_code == 404


def test_ask_without_key_explains_what_to_do(client):
    res = client.post("/ask", json={"video_title": "t", "timestamp": "1:00", "user_question": "q", "image": "aGk="})
    assert "GEMINI_API_KEY" in res.json()["answer"]


def test_lambda_uses_tmp(monkeypatch):
    monkeypatch.delenv("SYLLABUS_PATH", raising=False)
    monkeypatch.setenv("AWS_LAMBDA_FUNCTION_NAME", "vidya")
    import main
    assert main._default_store() == Path("/tmp/syllabus.json")
