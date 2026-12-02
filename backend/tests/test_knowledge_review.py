from __future__ import annotations

import pytest
from fastapi import HTTPException
from sqlalchemy.pool import StaticPool
from sqlmodel import Session, SQLModel, create_engine

from app.db.models import KnowledgeConcept, KnowledgeReviewProposal, User
from app.knowledge.okf import render_okf_markdown
from app.knowledge.review import approve_proposal, can_approve, reject_proposal
from app.knowledge.schema import KnowledgeUnitWriteRequest


def _session() -> Session:
    engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
    SQLModel.metadata.create_all(engine)
    return Session(engine)


def _unit() -> dict:
    return KnowledgeUnitWriteRequest(
        tenant_id="tenant_review", concept_type="business_rule", title="报销限额",
        summary="单笔报销不得超过三万元", body_md="限额为 30000 元",
    ).model_dump()


def test_update_approval_deprecates_old_and_increments_version() -> None:
    with _session() as db:
        admin = User(id="admin", tenant_id="tenant_review", username="admin", password_hash="x", role="admin")
        old = KnowledgeConcept(
            id="old", tenant_id="tenant_review", knowledge_base_id="kb_review",
            knowledge_base_version_id="kbver_review", concept_id="units/old",
            concept_type="business_rule", title="报销限额", description="单笔不得超过五万元",
            content_md=render_okf_markdown({"type": "business_rule", "title": "报销限额", "version": 2}, "限额为 50000 元"),
            frontmatter_json={"version": 2}, status="active",
        )
        proposal = KnowledgeReviewProposal(
            id="proposal", tenant_id="tenant_review", knowledge_base_id="kb_review",
            knowledge_base_version_id="kbver_review", source_kind="oral_correction",
            title="报销限额修订", proposed_action="update", old_unit_id="old",
            proposed_units_json=[_unit()], conflict_diff_json=[{"field": "summary", "old": "五万元", "new": "三万元"}],
        )
        db.add_all([admin, old, proposal])
        db.commit()
        new = approve_proposal(db, proposal, admin)[0]
        assert db.get(KnowledgeConcept, "old").status == "deprecated"
        assert new.status == "active"
        assert new.frontmatter_json["version"] == 3
        assert new.description == "单笔报销不得超过三万元"
        assert proposal.status == "approved"
        with pytest.raises(HTTPException) as error:
            approve_proposal(db, proposal, admin)
        assert error.value.status_code == 409


def test_member_cannot_approve_or_reject() -> None:
    with _session() as db:
        member = User(id="member", tenant_id="tenant_review", username="member", password_hash="x", role="member")
        proposal = KnowledgeReviewProposal(
            tenant_id="tenant_review", knowledge_base_id="kb_review",
            knowledge_base_version_id="kbver_review", source_kind="negative_feedback",
            title="新规则", proposed_units_json=[_unit()],
        )
        db.add_all([member, proposal])
        db.commit()
        assert not can_approve("kb_review", member)
        for operation in (lambda: approve_proposal(db, proposal, member), lambda: reject_proposal(db, proposal, member)):
            with pytest.raises(HTTPException) as error:
                operation()
            assert error.value.status_code == 403
        assert proposal.status == "pending"


def test_edit_approval_validates_summary() -> None:
    with _session() as db:
        admin = User(id="admin", tenant_id="tenant_review", username="admin", password_hash="x", role="admin")
        proposal = KnowledgeReviewProposal(
            tenant_id="tenant_review", knowledge_base_id="kb_review",
            knowledge_base_version_id="kbver_review", source_kind="memory_promotion",
            title="新规则", proposed_units_json=[_unit()],
        )
        db.add_all([admin, proposal])
        db.commit()
        edited = KnowledgeUnitWriteRequest.model_validate({**_unit(), "summary": "调整后的摘要"})
        new = approve_proposal(db, proposal, admin, [edited])[0]
        assert new.description == "调整后的摘要"
