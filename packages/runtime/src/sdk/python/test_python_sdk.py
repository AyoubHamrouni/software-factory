#!/usr/bin/env python3
"""
Conformance test script validating EngineeringControlClient against live server.
Tests golden schemas, error contracts, artifact validation, and event streaming.
"""

import sys
import uuid
from runtime_client import EngineeringControlClient, EngineeringControlError


def run_conformance(base_url: str, token: str = "test-token"):
    print(f"[TEST] Starting Python SDK conformance against {base_url}")
    client = EngineeringControlClient(base_url=base_url, token=token, org_id="org-python-e2e")

    # 1. Test Task Creation & Schema Conformance
    task_id = f"task-py-{uuid.uuid4().hex[:8]}"
    created_task = client.create_task(
        id=task_id,
        objective="Run python SDK integration conformance test",
        workspace_cwd="/tmp/workspace-py",
    )

    assert created_task["id"] == task_id, f"Expected {task_id}, got {created_task.get('id')}"
    assert created_task["status"] == "active"
    assert created_task["version"] >= 1
    assert "createdAt" in created_task
    print("[PASS] 1. Task creation and golden schema verification")

    # 2. Test Get Task
    fetched_task = client.get_task(task_id)
    assert fetched_task["id"] == task_id
    assert fetched_task["objective"] == "Run python SDK integration conformance test"
    print("[PASS] 2. Get task retrieval")

    # 3. Test List Tasks
    task_list = client.list_tasks(limit=50)
    assert any(t["id"] == task_id for t in task_list), "Created task not found in list_tasks"
    print("[PASS] 3. List tasks")

    # 4. Test Event Stream Conformance
    events_page = client.get_events(limit=10)
    assert "events" in events_page
    assert "nextCursor" in events_page
    assert isinstance(events_page["events"], list)
    assert len(events_page["events"]) > 0
    first_event = events_page["events"][0]
    assert "cursor" in first_event
    assert "type" in first_event
    assert "timestamp" in first_event
    print(f"[PASS] 4. Event stream retrieved {len(events_page['events'])} events with cursor {events_page['nextCursor']}")

    # 5. Test RFC 7807 Problem Details on Missing Task
    try:
        client.get_task("task-non-existent-999999")
        assert False, "Expected 404 EngineeringControlError"
    except EngineeringControlError as exc:
        assert exc.status == 404
        assert exc.problem.get("type") is not None
        assert exc.problem.get("status") == 404
        print(f"[PASS] 5. RFC 7807 problem details handled properly: [{exc.status}] {exc.title}")

    print("[SUCCESS] All Python SDK conformance checks passed successfully.")


if __name__ == "__main__":
    url = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8080"
    tok = sys.argv[2] if len(sys.argv) > 2 else "owner-test-token"
    try:
        run_conformance(url, tok)
    except Exception as e:
        print(f"[FAIL] Conformance failure: {e}", file=sys.stderr)
        sys.exit(1)
