from __future__ import annotations

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import update
from sqlmodel import Session, select

from app.db.models import KnowledgeConcept, KnowledgeReviewProposal, User, utc_now
from app.knowledge.okf import render_okf_markdown, upsert_concepts
from app.knowledge.schema import KnowledgeUnitWriteRequest

UNIT_TYPES = {"business_rule", "glossary", "playbook", "case", "guardrail_rule"}


def can_approve(kb_id: str, user: User) -> bool:
    """The one policy entry point for knowledge proposal decisions."""
    return bool(kb_id and user.role == "admin")


def _require_pending(proposal: KnowledgeReviewProposal, user: User) -> None:
    if proposal.tenant_id != user.tenant_id or not can_approve(proposal.knowledge_base_id, user):
        raise HTTPException(status_code=403, detail="Knowledge approval is restricted to administrators")
    if proposal.status != "pending":
        raise HTTPException(status_code=409, detail="Proposal has already been decided")


def _claim_pending(db: Session, proposal: KnowledgeReviewProposal) -> None:
    result = db.exec(
        update(KnowledgeReviewProposal)
        .where(KnowledgeReviewProposal.id == proposal.id, KnowledgeReviewProposal.status == "pending")
        .values(status="deciding")
    )
    if result.rowcount != 1:
        raise HTTPException(status_code=409, detail="Proposal has already been decided")


def approve_proposal(
    db: Session,
    proposal: KnowledgeReviewProposal,
    user: User,
    edited_units: list[KnowledgeUnitWriteRequest] | None = None,
) -> list[KnowledgeConcept]:
    _require_pending(proposal, user)
    if proposal.proposed_action not in {"create", "update"}:
        raise HTTPException(status_code=422, detail="Unsupported proposal action")
    try:
        source_units = edited_units if edited_units is not None else [
            KnowledgeUnitWriteRequest.model_validate(item) for item in proposal.proposed_units_json
        ]
    except ValidationError as error:
        raise HTTPException(status_code=422, detail="Invalid proposed knowledge unit") from error
    if len(source_units) != 1:
        raise HTTPException(status_code=422, detail="A proposal must contain exactly one unit")
    unit = source_units[0]
    if unit.tenant_id != proposal.tenant_id:
        raise HTTPException(status_code=422, detail="Proposal tenant mismatch")
    if not unit.title.strip() or not unit.summary.strip():
        raise HTTPException(status_code=422, detail="Title and summary are required")
    if unit.effective_from and unit.effective_until and unit.effective_from > unit.effective_until:
        raise HTTPException(status_code=422, detail="Invalid effective dates")
    if unit.concept_type == "guardrail_rule":
        from app.api.knowledge_bases import _validate_guardrail_meta

        _validate_guardrail_meta(unit.structured_meta)
    elif unit.structured_meta:
        raise HTTPException(status_code=422, detail="Only guardrail rules support assertions")
    for related_id in unit.related_concept_ids:
        related = db.exec(select(KnowledgeConcept.id).where(
            KnowledgeConcept.tenant_id == proposal.tenant_id,
            KnowledgeConcept.knowledge_base_version_id == proposal.knowledge_base_version_id,
            KnowledgeConcept.concept_id == related_id,
            KnowledgeConcept.concept_type.in_(UNIT_TYPES),
            KnowledgeConcept.status == "active",
        )).first()
        if not related:
            raise HTTPException(status_code=422, detail="Related knowledge unit does not exist")

    old = None
    if proposal.proposed_action == "update":
        old = db.get(KnowledgeConcept, proposal.old_unit_id) if proposal.old_unit_id else None
        if (
            old is None
            or old.tenant_id != proposal.tenant_id
            or old.knowledge_base_id != proposal.knowledge_base_id
            or old.knowledge_base_version_id != proposal.knowledge_base_version_id
            or old.concept_type not in UNIT_TYPES
            or old.status != "active"
        ):
            raise HTTPException(status_code=409, detail="Current rule is no longer active")
    version = int((old.frontmatter_json or {}).get("version") or 1) + 1 if old else 1
    from uuid import uuid4

    frontmatter = {
        "type": unit.concept_type,
        "title": unit.title.strip(),
        "description": unit.summary.strip(),
        "version": version,
        "source_kind": proposal.source_kind,
        "related_concept_ids": unit.related_concept_ids,
        "effective_from": unit.effective_from or "",
        "effective_until": unit.effective_until or "",
        "structured_meta": unit.structured_meta if unit.concept_type == "guardrail_rule" else {},
    }
    _claim_pending(db, proposal)
    new = upsert_concepts(
        db,
        proposal.tenant_id,
        proposal.knowledge_base_id,
        proposal.knowledge_base_version_id,
        [{
            "concept_id": f"units/{uuid4()}",
            "content_md": render_okf_markdown(frontmatter, unit.body_md),
            "source_refs": [proposal.source_ref_json] if proposal.source_ref_json else [],
            "status": "active",
        }],
        commit=False,
    )[0]
    if old:
        old.status = "deprecated"
        old.updated_at = utc_now()
        db.add(old)
    proposal.status = "approved"
    proposal.decided_by_user_id = user.id
    proposal.decided_at = utc_now()
    proposal.updated_at = utc_now()
    db.add(proposal)
    db.commit()
    db.refresh(new)
    return [new]


def reject_proposal(
    db: Session, proposal: KnowledgeReviewProposal, user: User, reason: str | None = None
) -> None:
    _require_pending(proposal, user)
    _claim_pending(db, proposal)
    proposal.status = "rejected"
    proposal.rejection_reason = reason.strip() if reason else None
    proposal.decided_by_user_id = user.id
    proposal.decided_at = utc_now()
    proposal.updated_at = utc_now()
    db.add(proposal)
    db.commit()
