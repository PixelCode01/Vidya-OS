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
    assert res.status_code == 503
    assert "GEMINI_API_KEY" in res.json()["answer"]


class FakeModels:
    def __init__(self):
        self.calls = []

    async def generate_content(self, model, contents):
        self.calls.append(contents)
        return type("Response", (), {"text": "  An answer.  "})()


@pytest.fixture
def fake_gemini(client, monkeypatch):
    import main
    models = FakeModels()
    aio = type("Aio", (), {"models": models})()
    monkeypatch.setattr(main, "get_gemini_client", lambda: type("Client", (), {"aio": aio})())
    return models


def test_ask_sends_image_and_question(client, fake_gemini):
    res = client.post("/ask", json={"video_title": "DSA", "timestamp": "01:30",
                                    "user_question": "What is this?", "image": "data:image/jpeg;base64,aGk="})
    assert res.json() == {"answer": "An answer."}
    parts = fake_gemini.calls[0]
    assert len(parts) == 2
    assert "What is this?" in parts[0].text and "01:30" in parts[0].text


def test_ask_without_screenshot_sends_text_only(client, fake_gemini):
    res = client.post("/ask", json={"user_question": "Explain recursion", "image": ""})
    assert res.status_code == 200
    assert len(fake_gemini.calls[0]) == 1


def test_ask_rejects_bad_input(client, fake_gemini):
    assert client.post("/ask", json={"user_question": "q", "image": "not base64!"}).status_code == 400
    assert client.post("/ask", json={"user_question": "", "image": ""}).status_code == 422
    assert client.post("/ask", json={"user_question": "q", "image": "data:text/html;base64,aGk="}).status_code == 400
    assert client.post("/ask", json={"user_question": "q", "image": "A" * 7_000_004}).status_code == 422
    assert not fake_gemini.calls


def test_ask_keeps_the_image_type(client, fake_gemini):
    client.post("/ask", json={"user_question": "q", "image": "data:image/png;base64,aGk="})
    assert fake_gemini.calls[0][1].inline_data.mime_type == "image/png"


def test_delete_topic(client):
    subject = first_subject(client)
    name = subject["topics"][0]["name"]
    res = client.delete("/progress/topic", params={"subject_id": subject["id"], "topic_name": name})
    assert res.status_code == 200
    assert name not in [t["name"] for t in first_subject(client)["topics"]]
    again = client.delete("/progress/topic", params={"subject_id": subject["id"], "topic_name": name})
    assert again.status_code == 404


def test_new_subject_cleans_topics(client):
    res = client.post("/progress/subject", json={"name": "  OS / Kernels ", "total_hours": 10,
                                                 "topics": ["Paging", " ", "Paging", "Scheduling "]})
    subject = res.json()["subject"]
    assert subject["name"] == "OS / Kernels"
    assert [t["name"] for t in subject["topics"]] == ["Paging", "Scheduling"]
    assert subject["id"].startswith("os___kernels")
    assert client.post("/progress/subject", json={"name": "   ", "total_hours": 1, "topics": []}).status_code == 422


def test_blank_topic_is_rejected(client):
    subject = first_subject(client)
    res = client.post(f"/progress/topic?subject_id={subject['id']}", json={"name": "   "})
    assert res.status_code == 422


def test_lambda_without_a_table_uses_tmp(monkeypatch):
    monkeypatch.delenv("SYLLABUS_PATH", raising=False)
    monkeypatch.delenv("SYLLABUS_TABLE", raising=False)
    monkeypatch.setenv("AWS_LAMBDA_FUNCTION_NAME", "vidya")
    from store import make_store
    assert make_store(BACKEND / "mock_syllabus.json").path == Path("/tmp/syllabus.json")


def test_current_topic(client):
    res = client.post("/progress/subject", json={"name": "Maths", "total_hours": 10, "topics": ["Limits", "Series"]})
    subject = res.json()["subject"]
    assert subject["current_topic"] == "Next: Limits"

    def mark(name, status):
        body = {"subject_id": subject["id"], "topic_name": name, "status": status}
        return client.patch("/progress/topic", json=body).json()["subject"]["current_topic"]

    assert mark("Series", "in_progress") == "Series"
    assert mark("Series", "completed") == "Next: Limits"
    assert mark("Limits", "completed") == "All done!"

    empty = client.post("/progress/subject", json={"name": "Empty", "total_hours": 1, "topics": []})
    assert empty.json()["subject"]["current_topic"] == "No topics yet"


def api_gateway_event(method, path, body=None):
    import json as _json
    return {
        "resource": "/{proxy+}", "path": path, "httpMethod": method,
        "headers": {"content-type": "application/json", "host": "abc.execute-api.ap-south-1.amazonaws.com"},
        "multiValueHeaders": {}, "queryStringParameters": None, "multiValueQueryStringParameters": None,
        "pathParameters": {"proxy": path.lstrip("/")}, "stageVariables": None,
        "requestContext": {"resourcePath": "/{proxy+}", "httpMethod": method, "path": "/Prod" + path,
                           "stage": "Prod", "requestId": "test", "identity": {"sourceIp": "127.0.0.1"}},
        "body": _json.dumps(body) if body is not None else None, "isBase64Encoded": False,
    }


def test_lambda_handler_serves_progress_and_saves_to_tmp(tmp_path, monkeypatch):
    """The SAM template points Lambda at main.handler; exercise it with API Gateway events."""
    monkeypatch.delenv("SYLLABUS_PATH", raising=False)
    monkeypatch.setenv("AWS_LAMBDA_FUNCTION_NAME", "vidya")
    monkeypatch.delenv("SYLLABUS_TABLE", raising=False)
    store = tmp_path / "syllabus.json"
    monkeypatch.setenv("SYLLABUS_PATH", str(store))  # stands in for /tmp
    import main
    importlib.reload(main)

    res = main.handler(api_gateway_event("GET", "/progress"), None)
    assert res["statusCode"] == 200
    subjects = json.loads(res["body"])["subjects"]
    assert subjects

    add = main.handler(api_gateway_event("POST", "/progress/subject",
                                         {"name": "Compilers", "total_hours": 10, "topics": ["Parsing"]}), None)
    assert add["statusCode"] == 200
    assert "Compilers" in store.read_text()


def test_oversized_input_is_rejected(client):
    long_name = "x" * 201
    post_subject = lambda **kw: client.post("/progress/subject", json={"name": "ML", "total_hours": 10, "topics": [], **kw})
    assert post_subject(name=long_name).status_code == 422
    assert post_subject(topics=[long_name]).status_code == 422
    assert post_subject(topics=[f"t{i}" for i in range(201)]).status_code == 422
    assert post_subject(total_hours=10001).status_code == 422

    subject = first_subject(client)
    url = f"/progress/topic?subject_id={subject['id']}"
    assert client.post(url, json={"name": long_name}).status_code == 422

    subject_id = post_subject(topics=[f"t{i}" for i in range(200)]).json()["subject"]["id"]
    res = client.post(f"/progress/topic?subject_id={subject_id}", json={"name": "one more"})
    assert res.status_code == 422


def test_exam_date_gives_hours_per_week(client):
    from datetime import date, timedelta

    exam = (date.today() + timedelta(days=14)).isoformat()
    res = client.post("/progress/subject", json={"name": "Compilers", "total_hours": 30,
                                                 "topics": ["Lexing", "Parsing", "Codegen"], "exam_date": exam})
    subject = res.json()["subject"]
    assert subject["exam_date"] == exam and subject["days_left"] == 14
    assert subject["hours_per_week"] == 15.0  # 30 hours over two weeks

    sid = subject["id"]
    client.patch("/progress/topic", json={"subject_id": sid, "topic_name": "Lexing", "status": "completed"})
    subject = next(s for s in client.get("/progress").json()["subjects"] if s["id"] == sid)
    assert subject["hours_per_week"] == 10.0  # 20 left

    res = client.patch(f"/progress/subject/{sid}", json={"exam_date": None})
    assert res.json()["subject"]["exam_date"] is None and res.json()["subject"]["hours_per_week"] is None
    assert client.patch(f"/progress/subject/{sid}", json={"exam_date": "soon"}).status_code == 422
    assert client.patch("/progress/subject/nope", json={"exam_date": exam}).status_code == 404

    past = (date.today() - timedelta(days=2)).isoformat()
    subject = client.patch(f"/progress/subject/{sid}", json={"exam_date": past}).json()["subject"]
    assert subject["days_left"] == -2 and subject["hours_per_week"] is None


def test_access_key(client, monkeypatch):
    monkeypatch.setenv("VIDYA_ACCESS_KEY", "a-long-access-key")
    assert client.get("/progress").status_code == 401
    assert client.get("/progress", headers={"X-Access-Key": "nope"}).status_code == 401
    assert client.get("/progress", headers={"X-Access-Key": "a-long-access-key"}).status_code == 200
    health = client.get("/health")
    assert health.status_code == 200 and health.json()["access_key_required"] is True
    preflight = client.options("/progress", headers={
        "Origin": "chrome-extension://abc", "Access-Control-Request-Method": "GET",
        "Access-Control-Request-Headers": "x-access-key"})
    assert preflight.status_code == 200


def test_no_access_key_by_default(client):
    assert client.get("/progress").status_code == 200
    assert client.get("/health").json()["access_key_required"] is False


def test_backup_round_trip(client, tmp_path):
    backup = client.get("/progress").json()
    backup["subjects"][0]["topics"][0]["status"] = "not_started"

    # starting over, then restoring the file brings everything back
    for subject in client.get("/progress").json()["subjects"]:
        client.delete(f"/progress/subject/{subject['id']}")
    assert client.get("/progress").json()["subjects"] == []

    res = client.put("/progress", json=backup)
    assert res.status_code == 200
    restored = client.get("/progress").json()
    assert [s["id"] for s in restored["subjects"]] == [s["id"] for s in backup["subjects"]]
    assert restored["subjects"][0]["topics"][0]["status"] == "not_started"
    assert restored["subjects"][0]["percent"] < backup["subjects"][0]["percent"]
    saved = json.loads((tmp_path / "syllabus.json").read_text())
    assert len(saved["subjects"]) == len(backup["subjects"])


def test_import_cleans_up_and_validates(client):
    res = client.put("/progress", json={"subjects": [
        {"name": "Compilers", "total_hours": 30, "topics": [
            {"name": "Parsing", "status": "completed"}, {"name": " Parsing ", "status": "not_started"},
            {"name": "Codegen"}]},
        {"id": "dup", "name": "A", "total_hours": 5},
        {"id": "dup", "name": "B", "total_hours": 5},
    ]})
    assert res.status_code == 200
    subjects = client.get("/progress").json()["subjects"]
    assert [t["name"] for t in subjects[0]["topics"]] == ["Parsing", "Codegen"]
    assert subjects[0]["completed_hours"] == 15
    assert len({s["id"] for s in subjects}) == 3

    assert client.put("/progress", json={"subjects": [{"name": "X", "total_hours": 0}]}).status_code == 422
    assert client.put("/progress", json={"subjects": [
        {"name": "X", "total_hours": 1, "topics": [{"name": "t", "status": "done"}]}]}).status_code == 422
    assert client.put("/progress", json=[]).status_code == 422


def test_completion_time_is_kept_and_cleared(client):
    subject = first_subject(client)
    name = subject["topics"][0]["name"]
    body = {"subject_id": subject["id"], "topic_name": name}
    client.patch("/progress/topic", json={**body, "status": "completed"})
    stamp = first_subject(client)["topics"][0]["completed_at"]
    assert stamp.endswith("+00:00")
    # marking it done again keeps the first time
    client.patch("/progress/topic", json={**body, "status": "completed"})
    assert first_subject(client)["topics"][0]["completed_at"] == stamp
    client.patch("/progress/topic", json={**body, "status": "in_progress"})
    assert "completed_at" not in first_subject(client)["topics"][0]

    # a backup brings the time back; it's dropped on topics that aren't done
    res = client.put("/progress", json={"subjects": [{"name": "OS", "total_hours": 10, "topics": [
        {"name": "Paging", "status": "completed", "completed_at": "2026-05-01T10:00:00"},
        {"name": "Threads", "status": "not_started", "completed_at": "2026-05-01T10:00:00+05:30"}]}]})
    assert res.status_code == 200
    topics = first_subject(client)["topics"]
    assert topics[0]["completed_at"] == "2026-05-01T10:00:00+00:00"
    assert "completed_at" not in topics[1]
