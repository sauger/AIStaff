from __future__ import annotations

# FastAPI uses dependency markers as default arguments throughout this API package.
# ruff: noqa: B008
from typing import Literal
from uuid import uuid4

from fastapi import APIRouter, Body, Depends, HTTPException, Query
from pydantic import BaseModel, Field
from sqlalchemy import func, or_
from sqlmodel import Session, select

from app.api.knowledge_bases import (
    _visible_knowledge_version,
    _writable_knowledge_version,
    concept_read,
    deprecate_knowledge_unit,
    save_knowledge_unit,
)
from app.db import get_session
from app.db.models import KnowledgeBase, KnowledgeConcept, KnowledgeReviewProposal, User
from app.knowledge.review import UNIT_TYPES, approve_proposal, can_approve, reject_proposal
from app.knowledge.schema import (
    KnowledgeConceptRead,
    KnowledgeUnitDeprecateRequest,
    KnowledgeUnitWriteRequest,
)
from app.security.auth import get_current_user
from app.security.permissions import ensure_tenant_admin, require_agent_scope_viewer

unit_router = APIRouter(prefix="/api", tags=["knowledge:units"])
proposal_router = APIRouter(prefix="/api/knowledge/proposals", tags=["knowledge:review"])


class ProposalRead(BaseModel):
    id: str
    knowledge_base_id: str
    knowledge_base_name: str
    source_kind: str
    title: str
    proposed_action: str
    proposed_units: list[dict]
    old_unit_id: str | None
    old_unit: KnowledgeConceptRead | None
    conflict_diff: list[dict]
    source_ref: dict
    context: dict
    submitter: str
    status: str
    rejection_reason: str | None
    created_at: str
    decided_at: str | None


class ProposalListRead(BaseModel):
    items: list[ProposalRead]
    pending_count: int
    total: int


class ApproveRequest(BaseModel):
    edited_units: list[KnowledgeUnitWriteRequest] | None = None


class RejectRequest(BaseModel):
    reason: str | None = Field(default=None, max_length=500)


def _proposal(db: Session, proposal_id: str, user: User) -> KnowledgeReviewProposal:
    row = db.get(KnowledgeReviewProposal, proposal_id)
    if row is None or row.tenant_id != user.tenant_id:
        raise HTTPException(status_code=404, detail="Proposal not found")
    return row


def _read(db: Session, row: KnowledgeReviewProposal) -> ProposalRead:
    kb = db.get(KnowledgeBase, row.knowledge_base_id)
    submitter = db.get(User, row.submitter_user_id) if row.submitter_user_id else None
    old = db.get(KnowledgeConcept, row.old_unit_id) if row.old_unit_id else None
    return ProposalRead(
        id=row.id,
        knowledge_base_id=row.knowledge_base_id,
        knowledge_base_name=kb.name if kb else row.knowledge_base_id,
        source_kind=row.source_kind,
        title=row.title,
        proposed_action=row.proposed_action,
        proposed_units=row.proposed_units_json or [],
        old_unit_id=row.old_unit_id,
        old_unit=concept_read(old) if old and old.tenant_id == row.tenant_id else None,
        conflict_diff=row.conflict_diff_json or [],
        source_ref=row.source_ref_json or {},
        context=row.context_json or {},
        submitter=(submitter.display_name or submitter.username) if submitter else "系统",
        status=row.status,
        rejection_reason=row.rejection_reason,
        created_at=row.created_at.isoformat(),
        decided_at=row.decided_at.isoformat() if row.decided_at else None,
    )


@unit_router.get("/knowledge-bases/{kb_id}/units", response_model=list[KnowledgeConceptRead])
def list_units(
    kb_id: str,
    tenant_id: str = Query(...),
    agent_id: str | None = Query(None),
    type: str | None = Query(None),
    status: str | None = Query(None),
    q: str | None = Query(None),
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_session),
    _user: User = Depends(require_agent_scope_viewer),
) -> list[KnowledgeConceptRead]:
    version = _visible_knowledge_version(db, tenant_id, kb_id, agent_id)
    stmt = select(KnowledgeConcept).where(
        KnowledgeConcept.tenant_id == tenant_id,
        KnowledgeConcept.knowledge_base_id == kb_id,
        KnowledgeConcept.knowledge_base_version_id == version.id,
        KnowledgeConcept.concept_type.in_(UNIT_TYPES),
        KnowledgeConcept.status != "deleted",
    )
    if type:
        stmt = stmt.where(KnowledgeConcept.concept_type == type)
    if status:
        stmt = stmt.where(KnowledgeConcept.status == status)
    if q:
        pattern = f"%{q.strip()}%"
        stmt = stmt.where(or_(KnowledgeConcept.title.ilike(pattern), KnowledgeConcept.description.ilike(pattern), KnowledgeConcept.content_md.ilike(pattern)))
    return [concept_read(row) for row in db.exec(stmt.order_by(KnowledgeConcept.updated_at.desc()).offset(offset).limit(limit)).all()]


@unit_router.post("/knowledge-bases/{kb_id}/units", response_model=KnowledgeConceptRead)
def create_unit(
    kb_id: str,
    request: KnowledgeUnitWriteRequest,
    agent_id: str | None = Query(None),
    db: Session = Depends(get_session),
    user: User = Depends(get_current_user),
) -> KnowledgeConceptRead:
    ensure_tenant_admin(request.tenant_id, user)
    return save_knowledge_unit(kb_id, f"units/{uuid4()}", request, agent_id, db, user)


@unit_router.put("/knowledge-units/{unit_id}", response_model=KnowledgeConceptRead)
def update_unit(
    unit_id: str,
    request: KnowledgeUnitWriteRequest,
    agent_id: str | None = Query(None),
    db: Session = Depends(get_session),
    user: User = Depends(get_current_user),
) -> KnowledgeConceptRead:
    ensure_tenant_admin(request.tenant_id, user)
    row = db.get(KnowledgeConcept, unit_id)
    if row is None or row.tenant_id != request.tenant_id or row.concept_type not in UNIT_TYPES:
        raise HTTPException(status_code=404, detail="Unit not found")
    version = _writable_knowledge_version(db, request.tenant_id, row.knowledge_base_id, agent_id, user)
    if version.id != row.knowledge_base_version_id:
        raise HTTPException(status_code=404, detail="Unit is not in the selected version")
    return save_knowledge_unit(row.knowledge_base_id, row.concept_id, request, agent_id, db, user)


@unit_router.post("/knowledge-units/{unit_id}/deprecate", response_model=KnowledgeConceptRead)
def deprecate_unit(
    unit_id: str,
    request: KnowledgeUnitDeprecateRequest,
    agent_id: str | None = Query(None),
    db: Session = Depends(get_session),
    user: User = Depends(get_current_user),
) -> KnowledgeConceptRead:
    ensure_tenant_admin(request.tenant_id, user)
    row = db.get(KnowledgeConcept, unit_id)
    if row is None or row.tenant_id != request.tenant_id or row.concept_type not in UNIT_TYPES:
        raise HTTPException(status_code=404, detail="Unit not found")
    version = _writable_knowledge_version(db, request.tenant_id, row.knowledge_base_id, agent_id, user)
    if version.id != row.knowledge_base_version_id:
        raise HTTPException(status_code=404, detail="Unit is not in the selected version")
    return deprecate_knowledge_unit(row.knowledge_base_id, row.concept_id, request, agent_id, db, user)


@proposal_router.get("", response_model=ProposalListRead)
def list_proposals(
    source_kind: str | None = Query(None),
    status: Literal["pending", "approved", "rejected"] = "pending",
    has_conflict: bool = False,
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_session),
    user: User = Depends(get_current_user),
) -> ProposalListRead:
    ensure_tenant_admin(user.tenant_id, user)
    base = select(KnowledgeReviewProposal).where(KnowledgeReviewProposal.tenant_id == user.tenant_id)
    pending_count = db.exec(select(func.count()).select_from(KnowledgeReviewProposal).where(
        KnowledgeReviewProposal.tenant_id == user.tenant_id,
        KnowledgeReviewProposal.status == "pending",
    )).one()
    stmt = base.where(KnowledgeReviewProposal.status == status)
    if source_kind:
        stmt = stmt.where(KnowledgeReviewProposal.source_kind == source_kind)
    rows = db.exec(stmt.order_by(KnowledgeReviewProposal.created_at.desc())).all()
    if has_conflict:
        rows = [row for row in rows if row.conflict_diff_json]
    return ProposalListRead(items=[_read(db, row) for row in rows[offset:offset + limit]], pending_count=pending_count, total=len(rows))


@proposal_router.get("/{proposal_id}", response_model=ProposalRead)
def get_proposal(
    proposal_id: str,
    db: Session = Depends(get_session),
    user: User = Depends(get_current_user),
) -> ProposalRead:
    ensure_tenant_admin(user.tenant_id, user)
    return _read(db, _proposal(db, proposal_id, user))


@proposal_router.post("/{proposal_id}/approve", response_model=list[KnowledgeConceptRead])
def approve(
    proposal_id: str,
    request: ApproveRequest = Body(default_factory=ApproveRequest),
    db: Session = Depends(get_session),
    user: User = Depends(get_current_user),
) -> list[KnowledgeConceptRead]:
    proposal = _proposal(db, proposal_id, user)
    if not can_approve(proposal.knowledge_base_id, user):
        raise HTTPException(status_code=403, detail="Approval forbidden")
    return [concept_read(row) for row in approve_proposal(db, proposal, user, request.edited_units)]


@proposal_router.post("/{proposal_id}/reject", response_model=ProposalRead)
def reject(
    proposal_id: str,
    request: RejectRequest = Body(default_factory=RejectRequest),
    db: Session = Depends(get_session),
    user: User = Depends(get_current_user),
) -> ProposalRead:
    proposal = _proposal(db, proposal_id, user)
    if not can_approve(proposal.knowledge_base_id, user):
        raise HTTPException(status_code=403, detail="Approval forbidden")
    reject_proposal(db, proposal, user, request.reason)
    return _read(db, proposal)
