"""DynamoDB storage, against moto's in-memory DynamoDB."""
import importlib
import sys
from pathlib import Path

import pytest

boto3 = pytest.importorskip("boto3")
moto = pytest.importorskip("moto")
from fastapi.testclient import TestClient  # noqa: E402

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
SEED = BACKEND / "mock_syllabus.json"


@pytest.fixture
def table(monkeypatch):
    monkeypatch.setenv("AWS_DEFAULT_REGION", "ap-south-1")
    monkeypatch.setenv("AWS_ACCESS_KEY_ID", "testing")
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "testing")
    with moto.mock_aws():
        t = boto3.resource("dynamodb").create_table(
            TableName="vidya-syllabus",
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}],
            AttributeDefinitions=[{"AttributeName": "pk", "AttributeType": "S"}],
            BillingMode="PAY_PER_REQUEST",
        )
        yield t


def test_empty_table_starts_from_the_seed_and_saves(table):
    from store import DynamoStore
    store = DynamoStore("vidya-syllabus", SEED, table=table)
    doc, version = store.load()
    assert version == 0 and doc["subjects"]
    doc["student"] = "Asha"
    store.save(doc, version)
    doc2, version2 = store.load()
    assert doc2["student"] == "Asha" and version2 == 1


def test_stale_write_is_refused(table):
    from store import Conflict, DynamoStore
    a = DynamoStore("vidya-syllabus", SEED, table=table)
    b = DynamoStore("vidya-syllabus", SEED, table=table)
    doc_a, va = a.load()
    doc_b, vb = b.load()
    a.save(doc_a, va)
    with pytest.raises(Conflict):
        b.save(doc_b, vb)


def test_api_on_dynamodb_shares_data_between_instances(table, monkeypatch):
    monkeypatch.setenv("SYLLABUS_TABLE", "vidya-syllabus")
    monkeypatch.delenv("SYLLABUS_PATH", raising=False)
    import main
    importlib.reload(main)
    assert main.store.name == "dynamodb"
    first = TestClient(main.app)
    res = first.post("/progress/subject", json={"name": "Compilers", "total_hours": 10, "topics": ["Parsing"]})
    assert res.status_code == 200

    # a second "instance": a fresh module load sees the same data
    importlib.reload(main)
    second = TestClient(main.app)
    names = [s["name"] for s in second.get("/progress").json()["subjects"]]
    assert "Compilers" in names
    assert second.get("/health").json()["storage"] == "dynamodb"
