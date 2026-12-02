from __future__ import annotations

import pytest
from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.pool import StaticPool
from sqlmodel import Session, SQLModel, create_engine, select

from app.api.memories import (
    MemoryCreate,
    MemoryPatch,
    PromoteRequest,
    create_agent_memory,
    delete_memory,
    get_memory,
    list_agent_memories,
    patch_memory,
    promote_memory,
)
from app.db.database import migrate_memory_tracks
from app.db.models import (
    AgentProfile,
    KnowledgeBase,
    KnowledgeBaseVersion,
    KnowledgeReviewProposal,
    MemoryRecord,
    User,
)


def _session():
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    SQLModel.metadata.create_all(engine)
    return Session(engine)


def test_memory_governance_permissions_and_promotion() -> None:
    with _session() as db:
        admin = User(
            id="admin", tenant_id="tenant", username="admin", role="admin", password_hash="x"
        )
        owner = User(id="owner", tenant_id="tenant", username="owner", password_hash="x")
        stranger = User(id="stranger", tenant_id="tenant", username="stranger", password_hash="x")
        db.add_all(
            [admin, owner, stranger, AgentProfile(id="agent", tenant_id="tenant", name="员工")]
        )
        db.add_all(
            [
                MemoryRecord(
                    id="profile",
                    tenant_id="tenant",
                    user_id="owner",
                    kind="profile",
                    agent_id="agent",
                    content="爱看表格",
                ),
                MemoryRecord(
                    id="episode",
                    tenant_id="tenant",
                    user_id="owner",
                    kind="fact",
                    track="episodic",
                    agent_id="agent",
                    content="供应商小王缺社保截图",
                    entity_keys=["小王"],
                ),
            ]
        )
        db.add(KnowledgeBase(id="kb", tenant_id="tenant", name="流程库"))
        db.add(
            KnowledgeBaseVersion(
                id="version", tenant_id="tenant", knowledge_base_id="kb", name="v1", status="active"
            )
        )
        db.commit()

        result = list_agent_memories("agent", None, None, 0, 20, owner, db)
        assert [row["id"] for row in result["items"]] == ["profile"]
        assert list_agent_memories("agent", "episodic", None, 0, 20, owner, db)["items"] == []
        assert list_agent_memories("agent", "episodic", "小王", 0, 20, admin, db)["total"] == 1
        for operation in (
            lambda: get_memory("profile", stranger, db),
            lambda: patch_memory("profile", MemoryPatch(content="篡改"), stranger, db),
            lambda: delete_memory("profile", stranger, db),
        ):
            with pytest.raises(HTTPException) as error:
                operation()
            assert error.value.status_code == 403
        updated = patch_memory(
            "profile", MemoryPatch(content="喜欢表格", importance=0.8), owner, db
        )
        assert updated["importance"] == 0.8
        with pytest.raises(HTTPException) as error:
            promote_memory("profile", PromoteRequest(knowledge_base_id="kb"), admin, db)
        assert error.value.status_code == 400
        promoted = promote_memory("episode", PromoteRequest(knowledge_base_id="kb"), admin, db)
        proposal = db.get(KnowledgeReviewProposal, promoted["proposal_id"])
        assert proposal.source_kind == "memory_promotion"
        assert proposal.proposed_units_json[0]["concept_type"] == "case"
        assert db.exec(select(MemoryRecord).where(MemoryRecord.id == "episode")).first() is not None
        assert delete_memory("profile", owner, db) == {"deleted": True}


def test_only_admin_can_create_work_situation() -> None:
    with _session() as db:
        admin = User(id="admin", tenant_id="tenant", username="admin", role="admin", password_hash="x")
        member = User(id="member", tenant_id="tenant", username="member", password_hash="x")
        db.add_all([admin, member, AgentProfile(id="agent", tenant_id="tenant", name="员工")])
        db.commit()
        payload = MemoryCreate(content="供应商小王缺社保截图", importance=0.8, entity_keys=["小王"])
        with pytest.raises(HTTPException) as error:
            create_agent_memory("agent", payload, member, db)
        assert error.value.status_code == 403
        result = create_agent_memory("agent", payload, admin, db)
        assert result["track"] == "episodic"
        assert result["entity_keys"] == ["小王"]
        assert result["agent_id"] == "agent"
        assert db.get(MemoryRecord, result["id"]).content == "供应商小王缺社保截图"


def test_memory_track_migration_is_repeatable() -> None:
    engine = create_engine(
        "sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool
    )
    with engine.begin() as connection:
        connection.execute(
            text(
                "CREATE TABLE memories (id VARCHAR PRIMARY KEY, metadata_json JSON, session_id VARCHAR)"
            )
        )
        connection.execute(text("CREATE TABLE sessions (id VARCHAR PRIMARY KEY, agent_id VARCHAR)"))
        connection.execute(text("INSERT INTO sessions VALUES ('session-b', 'agent-b')"))
        connection.execute(
            text("INSERT INTO memories VALUES ('one', '{\"agent_id\": \"agent-a\"}', NULL)")
        )
        connection.execute(text("INSERT INTO memories VALUES ('two', '{}', 'session-b')"))
        migrate_memory_tracks(connection)
        migrate_memory_tracks(connection)
        rows = connection.execute(
            text("SELECT track, agent_id, entity_keys FROM memories ORDER BY id")
        ).all()
    assert rows == [("profile", "agent-a", "[]"), ("profile", "agent-b", "[]")]
