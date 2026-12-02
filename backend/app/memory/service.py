from __future__ import annotations

import hashlib
import re
from dataclasses import dataclass
from typing import Any

from sqlalchemy import and_, or_
from sqlmodel import Session, select

from app import paths
from app.contacts.identity import memory_contact_ids
from app.db.models import ChatSession, MemoryRecord, ModelConfig, PersonContact, Tool, User, utc_now
from app.llm import LLMClient
from app.observability.spans import llm_operation
from app.session.session_schema import ChatTurnRequest, StepAgentResult
from app.session.turn_speaker import portrait_contact_id
from app.tools.tool_schema import ToolResult


PROMPT_PATH = paths.resource_dir() / "app" / "llm" / "prompts" / "memory_extractor_prompt.md"
MEMORY_SOURCE = "model_memory_extractor"
PROFILE_NAME_KEY = "preferred_name"
ALLOWED_MEMORY_KINDS = {"profile", "preference", "fact"}


@dataclass(frozen=True)
class _ContactMemoryScope:
    """Recall and upsert share one contact, including rows merged into it."""

    contact_id: str
    contact_ids: tuple[str, ...]
    linked_user_ids: tuple[str, ...]


class MemoryService:
    def __init__(self, db: Session):
        self.db = db

    def recall(
        self,
        tenant_id: str,
        user_id: str,
        query: str,
        limit: int | None = None,
        agent_id: str | None = None,
        contact_id: str | None = None,
    ) -> list[MemoryRecord]:
        del query, limit
        return self.context_memories(
            tenant_id,
            user_id,
            agent_id=agent_id,
            contact_id=contact_id,
        )

    def context_memories(
        self,
        tenant_id: str,
        user_id: str,
        *,
        agent_id: str | None = None,
        contact_id: str | None = None,
    ) -> list[MemoryRecord]:
        return [
            row
            for row in self._list_user_memories(
                tenant_id,
                user_id,
                limit=None,
                agent_id=agent_id,
                contact_id=contact_id,
            )
            if row.kind in ALLOWED_MEMORY_KINDS
        ]

    def capture_turn(
        self,
        request: ChatTurnRequest,
        session: ChatSession,
        step_result: StepAgentResult,
        tool_result: ToolResult | None,
        model_config: ModelConfig,
        conversation_messages: list[dict[str, str]],
    ) -> list[MemoryRecord]:
        from app.core.context_projection import compact_step_result

        if not request.user_id:
            return []

        agent_id = session.agent_id
        contact_id = portrait_contact_id(request, session) or None
        user = self.db.get(User, request.user_id)
        username = user.username if user else request.user_id
        existing_rows = self._list_user_memories(
            request.tenant_id,
            request.user_id,
            limit=30,
            normalize=False,
            agent_id=agent_id,
            contact_id=contact_id,
        )
        with llm_operation("memory.capture", existing_count=len(existing_rows)):
            raw_delta = LLMClient(model_config).generate_json(
                PROMPT_PATH.read_text(encoding="utf-8"),
                {
                    "conversation_context": {
                        "messages": conversation_messages
                    },
                    "existing_memories": _memories_for_model(existing_rows),
                    "step_result": compact_step_result(step_result.model_dump(mode="json")),
                    "tool_result": tool_result.model_dump(mode="json") if tool_result else None,
                },
            )
        records: list[MemoryRecord] = []
        for update in _normalize_memory_updates(raw_delta):
            if update["operation"] == "delete":
                self._delete_keyed_memory(
                    request.tenant_id,
                    request.user_id,
                    update["kind"],
                    update["key"],
                    agent_id=agent_id,
                    contact_id=contact_id,
                )
                continue
            records.append(
                self._upsert_keyed_memory(
                    tenant_id=request.tenant_id,
                    user_id=request.user_id,
                    username=username,
                    session_id=session.id,
                    kind=update["kind"],
                    key=update["key"],
                    content=update["content"],
                    importance=update["importance"],
                    metadata={
                        "source": MEMORY_SOURCE,
                        "key": update["key"],
                        "reason": update.get("reason"),
                        "agent_id": agent_id,
                    },
                    agent_id=agent_id,
                    contact_id=contact_id,
                )
            )

        return records

    def _list_user_memories(
        self,
        tenant_id: str,
        user_id: str,
        limit: int | None = 80,
        normalize: bool = True,
        agent_id: str | None = None,
        contact_id: str | None = None,
    ) -> list[MemoryRecord]:
        scope = self._contact_scope(tenant_id, user_id, contact_id)
        statement = select(MemoryRecord).where(
            MemoryRecord.tenant_id == tenant_id,
            MemoryRecord.kind != "conversation",
        )
        statement = statement.where(self._owner_filter(user_id, scope))
        statement = statement.order_by(MemoryRecord.updated_at.desc())
        if limit is not None:
            statement = statement.limit(limit * 5 if agent_id else limit)
        rows = list(self.db.exec(statement).all())
        if agent_id:
            rows = [row for row in rows if self._memory_matches_agent(row, agent_id)]
        if limit is not None:
            rows = rows[:limit]
        if not normalize:
            return rows
        return memory_rows_for_read(
            rows,
            scope_contact_id=scope.contact_id if scope is not None else None,
        )

    def _upsert_keyed_memory(
        self,
        tenant_id: str,
        user_id: str,
        username: str | None,
        session_id: str,
        kind: str,
        key: str,
        content: str,
        importance: float,
        metadata: dict[str, Any],
        agent_id: str | None = None,
        contact_id: str | None = None,
    ) -> MemoryRecord:
        scope = self._contact_scope(tenant_id, user_id, contact_id)
        existing, duplicates = self._find_keyed_memory_candidates(
            tenant_id,
            user_id,
            kind,
            key,
            agent_id=agent_id,
            contact_id=contact_id,
            scope=scope,
        )
        now = utc_now()
        if existing:
            existing.content = content[:1200]
            existing.username = username
            existing.session_id = session_id
            existing.importance = importance
            existing.updated_at = now
            existing.metadata_json = {**(existing.metadata_json or {}), **metadata}
            if agent_id:
                existing.agent_id = agent_id
            record = existing
        else:
            record = MemoryRecord(
                tenant_id=tenant_id,
                user_id=user_id,
                username=username,
                session_id=session_id,
                kind=kind,
                content=content[:1200],
                importance=importance,
                metadata_json=metadata,
                agent_id=agent_id,
            )
            self.db.add(record)
        self._stamp_contact_id(record, session_id, scope.contact_id if scope is not None else None)

        for duplicate in duplicates:
            if duplicate.id != record.id:
                self.db.delete(duplicate)
        self.db.add(record)
        return record

    def _delete_keyed_memory(
        self,
        tenant_id: str,
        user_id: str,
        kind: str,
        key: str,
        agent_id: str | None = None,
        contact_id: str | None = None,
    ) -> None:
        existing, duplicates = self._find_keyed_memory_candidates(
            tenant_id,
            user_id,
            kind,
            key,
            agent_id=agent_id,
            contact_id=contact_id,
        )
        for row in [existing, *duplicates]:
            if row:
                self.db.delete(row)

    def _find_keyed_memory_candidates(
        self,
        tenant_id: str,
        user_id: str,
        kind: str,
        key: str,
        agent_id: str | None = None,
        contact_id: str | None = None,
        scope: _ContactMemoryScope | None = None,
    ) -> tuple[MemoryRecord | None, list[MemoryRecord]]:
        if scope is None and contact_id:
            scope = self._contact_scope(tenant_id, user_id, contact_id)
        statement = select(MemoryRecord).where(
            MemoryRecord.tenant_id == tenant_id,
            MemoryRecord.kind == kind,
        )
        statement = statement.where(self._owner_filter(user_id, scope))
        rows = list(self.db.exec(statement.order_by(MemoryRecord.updated_at.desc())).all())
        if agent_id:
            rows = [row for row in rows if self._memory_matches_agent(row, agent_id)]
        candidates = [row for row in rows if _memory_matches_key(row, key)]
        if not candidates:
            return None, []
        return candidates[0], candidates[1:]

    def _upsert_summary(
        self,
        tenant_id: str,
        user_id: str,
        username: str | None,
        session_id: str,
        summary: str,
        metadata: dict[str, Any],
        agent_id: str | None = None,
    ) -> MemoryRecord:
        summary_rows = list(
            self.db.exec(
                select(MemoryRecord)
                .where(
                    MemoryRecord.tenant_id == tenant_id,
                    MemoryRecord.user_id == user_id,
                    MemoryRecord.kind == "summary",
                )
                .order_by(MemoryRecord.updated_at.desc())
            ).all()
        )
        if agent_id:
            existing = next((row for row in summary_rows if self._memory_matches_agent(row, agent_id)), None)
        else:
            existing = summary_rows[0] if summary_rows else None
        now = utc_now()
        if existing:
            existing.content = summary[:1800]
            existing.username = username
            existing.session_id = session_id
            existing.importance = 0.8
            existing.updated_at = now
            existing.metadata_json = {
                **(existing.metadata_json or {}),
                **metadata,
                "agent_id": agent_id,
                "turn_count": int((existing.metadata_json or {}).get("turn_count", 0)) + 1,
            }
            self._stamp_contact_id(existing, session_id)
            self.db.add(existing)
            return existing
        record = MemoryRecord(
            tenant_id=tenant_id,
            user_id=user_id,
            username=username,
            session_id=session_id,
            kind="summary",
            content=summary[:1800],
            importance=0.8,
            metadata_json={**metadata, "agent_id": agent_id, "turn_count": 1},
        )
        self._stamp_contact_id(record, session_id)
        self.db.add(record)
        return record

    def _stamp_contact_id(
        self,
        record: MemoryRecord,
        session_id: str | None,
        contact_id: str | None = None,
    ) -> None:
        if contact_id:
            record.contact_id = contact_id
            return
        if record.contact_id or not session_id:
            return
        session = self.db.get(ChatSession, session_id)
        if session is not None and session.contact_id:
            record.contact_id = session.contact_id

    def _contact_scope(
        self,
        tenant_id: str,
        user_id: str,
        contact_id: str | None,
    ) -> _ContactMemoryScope | None:
        raw_id = str(contact_id or "").strip()
        if not raw_id:
            return None
        scoped = memory_contact_ids(self.db, tenant_id, raw_id)
        if scoped is None:
            return None
        canonical_id, contact_ids = scoped
        linked: set[str] = set()
        current_user_id = str(user_id or "").strip()
        if current_user_id:
            linked.add(current_user_id)
        for scoped_id in contact_ids:
            row = self.db.get(PersonContact, scoped_id)
            if row is None:
                continue
            if row.web_user_id:
                linked.add(row.web_user_id)
            if row.channel_user_id:
                linked.add(row.channel_user_id)
        return _ContactMemoryScope(
            contact_id=canonical_id,
            contact_ids=contact_ids,
            linked_user_ids=tuple(sorted(linked)),
        )

    @staticmethod
    def _owner_filter(user_id: str, scope: _ContactMemoryScope | None):
        if scope is None:
            return MemoryRecord.user_id == user_id
        filters = [MemoryRecord.contact_id.in_(scope.contact_ids)]
        if scope.linked_user_ids:
            filters.append(
                and_(
                    MemoryRecord.contact_id.is_(None),
                    MemoryRecord.user_id.in_(scope.linked_user_ids),
                )
            )
        return or_(*filters)

    def _memory_matches_agent(self, record: MemoryRecord, agent_id: str | None) -> bool:
        if memory_matches_agent(record, agent_id):
            return True
        if not agent_id or memory_agent_id(record) or not record.session_id:
            return False
        session = self.db.get(ChatSession, record.session_id)
        return bool(session and session.agent_id == agent_id)


def memory_read(record: MemoryRecord) -> dict[str, Any]:
    return {
        "id": record.id,
        "tenant_id": record.tenant_id,
        "user_id": record.user_id,
        "username": record.username,
        "session_id": record.session_id,
        "kind": record.kind,
        "track": record.track,
        "agent_id": memory_agent_id(record),
        "entity_keys": record.entity_keys or [],
        "last_recalled_at": record.last_recalled_at.isoformat() if record.last_recalled_at else None,
        "content": record.content,
        "importance": record.importance,
        "metadata": record.metadata_json or {},
        "created_at": record.created_at.isoformat(),
        "updated_at": record.updated_at.isoformat(),
    }


def _memories_for_model(records: list[MemoryRecord]) -> str:
    lines: list[str] = []
    for record in records:
        key = str((record.metadata_json or {}).get("key") or "").strip()
        label = "/".join(part for part in (record.kind, key) if part)
        lines.append(f"- {label}: {record.content}" if label else f"- {record.content}")
    return "\n".join(lines)


def memory_rows_for_read(
    rows: list[MemoryRecord],
    *,
    scope_contact_id: str | None = None,
) -> list[MemoryRecord]:
    visible: list[MemoryRecord] = []
    seen_keys: set[tuple[str, str, str | None, str]] = set()
    for row in rows:
        # 无 contact 范围时仍按 user_id 去重，保持原来的用户记忆行为。
        owner = scope_contact_id or row.user_id
        dedupe_key = (owner, row.kind, memory_agent_id(row), _read_dedupe_key(row))
        if dedupe_key in seen_keys:
            continue
        seen_keys.add(dedupe_key)
        visible.append(row)
    return visible


def memory_agent_id(record: MemoryRecord) -> str | None:
    if record.agent_id:
        return record.agent_id
    metadata = record.metadata_json or {}
    value = metadata.get("agent_id")
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def memory_matches_agent(record: MemoryRecord, agent_id: str | None) -> bool:
    if not agent_id:
        return True
    return memory_agent_id(record) == agent_id


def tool_read_for_activity(tool: Tool | None, result: ToolResult | None = None) -> dict[str, Any]:
    return {
        "name": result.tool_name if result else tool.name if tool else "",
        "display_name": tool.display_name if tool else None,
        "description": tool.description if tool else None,
        "success": result.success if result else None,
    }


def _normalize_memory_updates(raw: dict[str, Any]) -> list[dict[str, Any]]:
    items = raw.get("memories")
    if not isinstance(items, list):
        return []

    updates: list[dict[str, Any]] = []
    for item in items:
        if not isinstance(item, dict):
            continue
        kind = str(item.get("kind") or "").strip()
        if kind not in ALLOWED_MEMORY_KINDS:
            continue
        content = str(item.get("content") or "").strip()
        operation = str(item.get("operation") or "upsert").strip().lower()
        if operation not in {"upsert", "delete"}:
            operation = "upsert"
        if operation == "upsert" and not content:
            continue
        key = _normalize_memory_key(item.get("key"), kind, content)
        updates.append(
            {
                "operation": operation,
                "kind": kind,
                "key": key,
                "content": content,
                "importance": _normalize_importance(item.get("importance")),
                "reason": str(item.get("reason") or "").strip()[:300],
            }
        )
    return updates


def _normalize_summary(raw: dict[str, Any]) -> str:
    value = raw.get("updated_summary") or raw.get("summary")
    if not isinstance(value, str):
        return ""
    return value.strip()[:1800]


def _normalize_memory_key(value: Any, kind: str, content: str) -> str:
    if isinstance(value, str):
        normalized = re.sub(r"[^a-zA-Z0-9_]+", "_", value.strip().lower()).strip("_")
        if normalized:
            return normalized[:80]
    digest = hashlib.md5(f"{kind}:{content}".encode("utf-8"), usedforsecurity=False).hexdigest()[:12]
    return f"{kind}_{digest}"


def _normalize_importance(value: Any) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.7
    return min(max(number, 0.0), 1.0)


def _memory_matches_key(record: MemoryRecord, key: str) -> bool:
    metadata = record.metadata_json or {}
    return metadata.get("key") == key


def _read_dedupe_key(record: MemoryRecord) -> str:
    metadata = record.metadata_json or {}
    key = metadata.get("key")
    if isinstance(key, str) and key.strip():
        return key.strip()
    if record.kind == "summary":
        return "summary"
    return record.id
