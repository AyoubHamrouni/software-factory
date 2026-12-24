"""
Engineering Runtime Python SDK Client.
Pure standard-library implementation without external dependencies.
"""

import hashlib
import json
import urllib.error
import urllib.parse
import urllib.request
from typing import Any, Dict, List, Optional


class EngineeringControlError(Exception):
    """Exception raised for HTTP errors returning RFC 7807 problem details."""

    def __init__(self, status: int, problem: Dict[str, Any]):
        self.status = status
        self.problem = problem
        self.type = problem.get("type", "about:blank")
        self.title = problem.get("title", f"HTTP {status}")
        self.detail = problem.get("detail", self.title)
        self.instance = problem.get("instance", "")
        super().__init__(f"[{self.status}] {self.title}: {self.detail}")


class EngineeringControlClient:
    """Client for the Engineering Control API."""

    def __init__(
        self,
        base_url: str,
        token: Optional[str] = None,
        org_id: Optional[str] = None,
    ):
        self.base_url = base_url.rstrip("/")
        self.token = token
        self.org_id = org_id or "org-default"

    def _request(
        self,
        method: str,
        path: str,
        body: Optional[Dict[str, Any]] = None,
        headers: Optional[Dict[str, str]] = None,
        binary: bool = False,
    ) -> Any:
        url = f"{self.base_url}{path}"
        req_headers: Dict[str, str] = {
            "x-org-id": self.org_id,
        }
        if self.token:
            req_headers["Authorization"] = f"Bearer {self.token}"
        if binary:
            req_headers["Accept"] = "application/octet-stream"
        if headers:
            req_headers.update(headers)

        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            req_headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=req_headers, method=method)

        try:
            with urllib.request.urlopen(req) as response:
                content = response.read()
                if binary:
                    return content
                if not content:
                    return {}
                return json.loads(content.decode("utf-8"))
        except urllib.error.HTTPError as exc:
            raw_err = exc.read().decode("utf-8")
            try:
                problem = json.loads(raw_err)
            except Exception:
                problem = {
                    "type": "https://engineering-runtime.dev/problems/http-error",
                    "title": exc.reason,
                    "status": exc.code,
                    "detail": raw_err,
                    "instance": path,
                }
            raise EngineeringControlError(exc.code, problem) from exc

    def create_task(
        self,
        objective: str,
        workspace_cwd: str = ".",
        id: Optional[str] = None,
        parent_task_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Creates a new engineering task."""
        payload: Dict[str, Any] = {
            "objective": objective,
            "workspaceCwd": workspace_cwd,
        }
        if id:
            payload["id"] = id
        if parent_task_id:
            payload["parentTaskId"] = parent_task_id

        return self._request("POST", "/api/v1/tasks", body=payload)

    def get_task(self, task_id: str) -> Dict[str, Any]:
        """Retrieves an engineering task by ID."""
        return self._request("GET", f"/api/v1/tasks/{urllib.parse.quote(task_id)}")

    def list_tasks(
        self,
        status: Optional[str] = None,
        limit: int = 100,
    ) -> List[Dict[str, Any]]:
        """Lists engineering tasks with optional status filter."""
        params: Dict[str, Any] = {"limit": limit}
        if status:
            params["status"] = status
        qs = urllib.parse.urlencode(params)
        res = self._request("GET", f"/api/v1/tasks?{qs}")
        return res.get("tasks", [])

    def get_approval(self, approval_id: str) -> Dict[str, Any]:
        """Retrieves an approval request by ID."""
        return self._request("GET", f"/api/v1/approvals/{urllib.parse.quote(approval_id)}")

    def submit_approval(
        self,
        approval_id: str,
        decision: str,
        reason: Optional[str] = None,
        approver_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Submits an approval decision ('approved' or 'rejected')."""
        payload: Dict[str, Any] = {"decision": decision}
        if reason:
            payload["reason"] = reason
        if approver_id:
            payload["approverId"] = approver_id

        return self._request(
            "POST",
            f"/api/v1/approvals/{urllib.parse.quote(approval_id)}/decide",
            body=payload,
        )

    def get_events(
        self,
        cursor: Optional[str] = None,
        limit: int = 50,
    ) -> Dict[str, Any]:
        """Retrieves cursor-paginated events from the control event stream."""
        params: Dict[str, Any] = {"limit": limit}
        if cursor:
            params["cursor"] = cursor
        qs = urllib.parse.urlencode(params)
        return self._request("GET", f"/api/v1/events?{qs}")

    def verify_artifact(self, artifact_id: str, expected_sha256: str) -> bool:
        """Downloads an artifact and verifies its SHA-256 digest against expected value."""
        content = self._request(
            "GET",
            f"/api/v1/artifacts/{urllib.parse.quote(artifact_id)}?download=true",
            binary=True,
        )
        actual_sha256 = hashlib.sha256(content).hexdigest().lower()
        clean_expected = expected_sha256.lower().removeprefix("sha256:")
        return actual_sha256 == clean_expected
