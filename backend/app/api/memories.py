from __future__ import annotations

# FastAPI dependency markers are intentionally used as default arguments.
# ruff: noqa: B008
from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlmodel import Session, select

from app.db import get_session
from app.db.models import (
    AgentProfile,
    ChatSession,
    KnowledgeBase,
    KnowledgeBaseVersion,
    KnowledgeReviewProposal,
    MemoryRecord,
    User,
    utc_now,
)
from app.memory.service import (
    memory_agent_id,
    memory_matches_agent,
    memory_read,
    memory_rows_for_read,
)
from app.security.auth import get_current_user, require_current_tenant
from app.security.permissions import agent_owned_by_user, is_admin_user
from app.security.tenant import ensure_tenant

router = APIRouter(prefix="/api/enterprise/memories", tags=["enterprise:memories"])
governance_router = APIRouter(prefix="/api", tags=["memory:governance"])


class MemoryPatch(BaseModel):
    content: str | None = Field(default=None, min_length=1, max_length=1200)
    importance: float | None = Field(default=None, ge=0, le=1)
    entity_keys: list[str] | None = None


class MemoryCreate(BaseModel):
    content: str = Field(min_length=1, max_length=1200)
    importance: float = Field(default=0.5, ge=0, le=1)
    entity_keys: list[str] = Field(default_factory=list, max_length=20)


class PromoteRequest(BaseModel):
    knowledge_base_id: str


def _governed_memory(db: Session, memory_id: str, user: User) -> MemoryRecord:
    row = db.get(MemoryRecord, memory_id)
    if row is None or row.tenant_id != user.tenant_id or row.kind == "conversation":
        raise HTTPException(status_code=404, detail="Memory not found")
    if not is_admin_user(user) and (row.user_id != user.id or row.track != "profile"):
        raise HTTPException(status_code=403, detail="Memory access denied")
    return row


@governance_router.get("/agents/{agent_id}/memories")
def list_agent_memories(
    agent_id: str,
    track: str | None = Query(default=None, pattern="^(profile|episodic)$"),
    q: str | None = Query(default=None),
    offset: int = Query(default=0, ge=0),
    limit: int = Query(default=20, ge=1, le=200),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_session),
) -> dict:
    agent = db.get(AgentProfile, agent_id)
    if agent is None or agent.tenant_id != current_user.tenant_id:
        raise HTTPException(status_code=404, detail="Agent not found")
    admin = is_admin_user(current_user)
    statement = select(MemoryRecord).where(
        MemoryRecord.tenant_id == current_user.tenant_id,
        MemoryRecord.kind != "conversation",
    )
    if not admin:
        statement = statement.where(
            MemoryRecord.user_id == current_user.id, MemoryRecord.track == "profile"
        )
    if track:
        statement = statement.where(MemoryRecord.track == track)
    rows = list(db.exec(statement.order_by(MemoryRecord.updated_at.desc())).all())
    session_agents = _session_agent_map(db, rows)
    rows = [row for row in rows if _memory_matches_agent(row, agent_id, session_agents)]
    if q and q.strip():
        needle = q.strip().casefold()
        rows = [
            row
            for row in rows
            if needle in row.content.casefold()
            or any(needle in key.casefold() for key in (row.entity_keys or []))
        ]
    return {
        "items": [memory_read(row) for row in rows[offset : offset + limit]],
        "total": len(rows),
    }


@governance_router.post("/agents/{agent_id}/memories", status_code=201)
def create_agent_memory(
    agent_id: str,
    payload: MemoryCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_session),
) -> dict:
    if not is_admin_user(current_user):
        raise HTTPException(status_code=403, detail="Administrator required")
    agent = db.get(AgentProfile, agent_id)
    if agent is None or agent.tenant_id != current_user.tenant_id:
        raise HTTPException(status_code=404, detail="Agent not found")
    content = payload.content.strip()
    if not content:
        raise HTTPException(status_code=422, detail="Content is required")
    entity_keys = list(dict.fromkeys(key.strip() for key in payload.entity_keys if key.strip()))
    if any(len(key) > 100 for key in entity_keys):
        raise HTTPException(status_code=422, detail="Entity key is too long")
    row = MemoryRecord(
        tenant_id=current_user.tenant_id,
        user_id=current_user.id,
        username=current_user.username,
        agent_id=agent_id,
        track="episodic",
        kind="episodic",
        content=content,
        importance=payload.importance,
        entity_keys=entity_keys,
        metadata_json={"source": "manual_entry", "agent_id": agent_id},
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    return memory_read(row)


@governance_router.get("/memories/{memory_id}")
def get_memory(
    memory_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_session),
) -> dict:
    return memory_read(_governed_memory(db, memory_id, current_user))


@governance_router.patch("/memories/{memory_id}")
def patch_memory(
    memory_id: str,
    payload: MemoryPatch,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_session),
) -> dict:
    row = _governed_memory(db, memory_id, current_user)
    changes = payload.model_fields_set
    if "content" in changes:
        if not payload.content or not payload.content.strip():
            raise HTTPException(status_code=422, detail="Content is required")
        row.content = payload.content.strip()
    if "importance" in changes:
        if payload.importance is None:
            raise HTTPException(status_code=422, detail="Importance is required")
        row.importance = payload.importance
    if "entity_keys" in changes:
        if row.track != "episodic":
            raise HTTPException(status_code=400, detail="Profile memories do not have entity keys")
        row.entity_keys = list(
            dict.fromkeys(key.strip() for key in (payload.entity_keys or []) if key.strip())
        )
    row.updated_at = utc_now()
    db.add(row)
    db.commit()
    db.refresh(row)
    return memory_read(row)


@governance_router.delete("/memories/{memory_id}")
def delete_memory(
    memory_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_session),
) -> dict:
    row = _governed_memory(db, memory_id, current_user)
    db.delete(row)
    db.commit()
    return {"deleted": True}


@governance_router.post("/memories/{memory_id}/promote")
def promote_memory(
    memory_id: str,
    payload: PromoteRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_session),
) -> dict:
    row = _governed_memory(db, memory_id, current_user)
    if row.track != "episodic":
        raise HTTPException(status_code=400, detail="Only episodic memories can be promoted")
    if not is_admin_user(current_user):
        raise HTTPException(status_code=403, detail="Administrator required")
    kb = db.get(KnowledgeBase, payload.knowledge_base_id)
    if kb is None or kb.tenant_id != current_user.tenant_id or kb.status != "active":
        raise HTTPException(status_code=404, detail="Knowledge base not found")
    version = db.exec(
        select(KnowledgeBaseVersion)
        .where(
            KnowledgeBaseVersion.tenant_id == current_user.tenant_id,
            KnowledgeBaseVersion.knowledge_base_id == kb.id,
            KnowledgeBaseVersion.status == "active",
        )
        .order_by(KnowledgeBaseVersion.created_at.desc())
    ).first()
    if version is None:
        raise HTTPException(status_code=409, detail="Knowledge base has no active version")
    existing = db.exec(
        select(KnowledgeReviewProposal).where(
            KnowledgeReviewProposal.tenant_id == current_user.tenant_id,
            KnowledgeReviewProposal.source_kind == "memory_promotion",
            KnowledgeReviewProposal.status == "pending",
        )
    ).all()
    if any(item.source_ref_json.get("memory_id") == row.id for item in existing):
        raise HTTPException(status_code=409, detail="Memory already has a pending proposal")
    title = (row.entity_keys[0] if row.entity_keys else row.content.splitlines()[0])[:200].strip()
    proposal = KnowledgeReviewProposal(
        tenant_id=current_user.tenant_id,
        knowledge_base_id=kb.id,
        knowledge_base_version_id=version.id,
        source_kind="memory_promotion",
        title=title,
        proposed_action="create",
        submitter_user_id=current_user.id,
        proposed_units_json=[
            {
                "tenant_id": current_user.tenant_id,
                "concept_type": "case",
                "title": title,
                "summary": row.content[:150],
                "body_md": row.content,
                "status": "draft",
                "related_concept_ids": [],
                "structured_meta": {},
            }
        ],
        source_ref_json={"memory_id": row.id, "agent_id": memory_agent_id(row)},
        context_json={"entity_keys": row.entity_keys or [], "user_id": row.user_id},
    )
    db.add(proposal)
    db.commit()
    return {"proposal_id": proposal.id, "status": proposal.status}


@router.get("")
def list_memories(
    tenant_id: str = Query(...),
    agent_id: str | None = Query(default=None),
    user_id: str | None = Query(default=None),
    username: str | None = Query(default=None),
    q: str | None = Query(default=None),
    limit: int = Query(default=100, ge=1, le=500),
    current_user: User = Depends(require_current_tenant),
    db: Session = Depends(get_session),
) -> list[dict]:
    ensure_tenant(db, tenant_id)
    can_view_all = _can_view_all_memories(db, tenant_id, agent_id, current_user)
    if not can_view_all and user_id and user_id != current_user.id:
        return []
    if not can_view_all and username and username != current_user.username:
        return []
    statement = select(MemoryRecord).where(
        MemoryRecord.tenant_id == tenant_id,
        MemoryRecord.kind != "conversation",
    )
    if can_view_all and user_id:
        statement = statement.where(MemoryRecord.user_id == user_id)
    elif not can_view_all:
        statement = statement.where(MemoryRecord.user_id == current_user.id)
    if can_view_all and username:
        statement = statement.where(MemoryRecord.username == username)
    fetch_limit = limit * 5 if agent_id else limit
    rows = list(
        db.exec(statement.order_by(MemoryRecord.updated_at.desc()).limit(fetch_limit)).all()
    )
    session_agents = _session_agent_map(db, rows) if agent_id else {}
    if agent_id:
        rows = [row for row in rows if _memory_matches_agent(row, agent_id, session_agents)]
    rows = memory_rows_for_read(rows[:limit])
    if q:
        needle = q.strip().lower()
        rows = [
            row
            for row in rows
            if needle in row.content.lower() or needle in (row.username or "").lower()
        ]
    return [_memory_read_with_inferred_agent(row, session_agents) for row in rows]


@router.delete("/me")
def clear_my_memories(
    tenant_id: str = Query(...),
    agent_id: str | None = Query(default=None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_session),
) -> dict:
    if tenant_id != current_user.tenant_id:
        raise HTTPException(status_code=403, detail="Tenant mismatch")
    ensure_tenant(db, tenant_id)
    rows = list(
        db.exec(
            select(MemoryRecord)
            .where(
                MemoryRecord.tenant_id == tenant_id,
                MemoryRecord.user_id == current_user.id,
                MemoryRecord.kind != "conversation",
            )
            .order_by(MemoryRecord.updated_at.desc())
        ).all()
    )
    session_agents = _session_agent_map(db, rows) if agent_id else {}
    if agent_id:
        rows = [row for row in rows if _memory_matches_agent(row, agent_id, session_agents)]
    deleted = len(rows)
    for row in rows:
        db.delete(row)
    db.commit()
    return {"deleted": deleted}


def _session_agent_map(db: Session, rows: list[MemoryRecord]) -> dict[str, str | None]:
    session_ids = sorted(
        {row.session_id for row in rows if row.session_id and not memory_agent_id(row)}
    )
    if not session_ids:
        return {}
    sessions = db.exec(select(ChatSession).where(ChatSession.id.in_(session_ids))).all()
    return {session.id: session.agent_id for session in sessions}


def _can_view_all_memories(
    db: Session,
    tenant_id: str,
    agent_id: str | None,
    current_user: User,
) -> bool:
    if is_admin_user(current_user):
        return True
    if not agent_id:
        return False
    agent = db.get(AgentProfile, agent_id)
    if not agent or agent.tenant_id != tenant_id:
        raise HTTPException(status_code=404, detail="Agent not found")
    return agent_owned_by_user(agent, current_user)


def _memory_matches_agent(
    row: MemoryRecord, agent_id: str, session_agents: dict[str, str | None]
) -> bool:
    if memory_matches_agent(row, agent_id):
        return True
    if memory_agent_id(row):
        return False
    return bool(row.session_id) and session_agents.get(row.session_id) == agent_id


def _memory_read_with_inferred_agent(
    row: MemoryRecord, session_agents: dict[str, str | None]
) -> dict:
    payload = memory_read(row)
    if memory_agent_id(row) or not row.session_id:
        return payload
    inferred_agent_id = session_agents.get(row.session_id)
    if inferred_agent_id:
        metadata = dict(payload.get("metadata") or {})
        metadata["agent_id"] = inferred_agent_id
        metadata["agent_id_source"] = "session"
        payload["metadata"] = metadata
    return payload
