"""Where the syllabus is kept.

Locally it's a JSON file. On Lambda a file only lives as long as one
instance, so the deployed stack keeps it in a DynamoDB table instead: one
item holding the whole document plus a version number. Each save is a
conditional write on that version, so two instances can't silently
overwrite each other's changes.
"""
import json
import os
from pathlib import Path

KEY = {"pk": "syllabus"}


class Conflict(Exception):
    """The syllabus was changed by another request since it was loaded."""


class JsonFileStore:
    name = "file"

    def __init__(self, path: Path, seed: Path):
        self.path = Path(path)
        self.seed = Path(seed)

    def load(self):
        source = self.path if self.path.exists() else self.seed
        return json.loads(source.read_text()), None

    def save(self, doc: dict, version) -> None:
        # Write to a temp file first so a crash mid-write can't leave broken JSON.
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(doc, indent=2))
        os.replace(tmp, self.path)


class DynamoStore:
    name = "dynamodb"

    def __init__(self, table_name: str, seed: Path, table=None):
        if table is None:
            import boto3  # part of the Lambda runtime; only needed when this store is used
            table = boto3.resource("dynamodb").Table(table_name)
        self.table = table
        self.seed = Path(seed)

    def load(self):
        item = self.table.get_item(Key=KEY, ConsistentRead=True).get("Item")
        if not item:
            return json.loads(self.seed.read_text()), 0
        return json.loads(item["doc"]), int(item["version"])

    def save(self, doc: dict, version: int) -> None:
        from botocore.exceptions import ClientError
        try:
            self.table.put_item(
                Item={**KEY, "doc": json.dumps(doc), "version": version + 1},
                ConditionExpression="attribute_not_exists(pk) OR version = :v",
                ExpressionAttributeValues={":v": version},
            )
        except ClientError as e:
            if e.response["Error"]["Code"] == "ConditionalCheckFailedException":
                raise Conflict() from e
            raise


def make_store(seed: Path):
    table = os.getenv("SYLLABUS_TABLE")
    if table:
        return DynamoStore(table, seed)
    if os.getenv("SYLLABUS_PATH"):
        path = Path(os.environ["SYLLABUS_PATH"])
    elif os.getenv("AWS_LAMBDA_FUNCTION_NAME"):
        # read-only code directory on Lambda; /tmp is the only writable place
        path = Path("/tmp/syllabus.json")
    else:
        path = seed
    return JsonFileStore(path, seed)
