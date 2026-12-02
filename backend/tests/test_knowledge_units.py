import pytest
from fastapi import HTTPException
from pydantic import ValidationError

from app.api.knowledge_bases import _validate_guardrail_meta
from app.knowledge.schema import KnowledgeUnitWriteRequest


def test_knowledge_unit_limits_and_types() -> None:
    valid = {
        "tenant_id": "tenant_test",
        "concept_type": "business_rule",
        "title": "请假审批",
        "summary": "请假超过三天须由主管审批",
    }
    assert KnowledgeUnitWriteRequest(**valid).status == "draft"
    for field, value in (("title", "x" * 201), ("summary", "x" * 151), ("concept_type", "unknown")):
        with pytest.raises(ValidationError):
            KnowledgeUnitWriteRequest(**{**valid, field: value})


@pytest.mark.parametrize(
    "assertion",
    [
        {"type": "argument_present", "argument": "employee_id"},
        {
            "type": "argument_one_of",
            "argument": "amount",
            "value": "high",
            "required_argument": "approval_id",
        },
        {"type": "precondition_tool_succeeded", "tool": "approval.check"},
    ],
)
def test_guardrail_accepts_only_complete_presets(assertion: dict) -> None:
    _validate_guardrail_meta({"target_tool": "expense.submit", "assertions": [assertion]})


@pytest.mark.parametrize(
    "meta",
    [
        {"target_tool": "", "assertions": [{"type": "argument_present", "argument": "id"}]},
        {"target_tool": "expense.submit", "assertions": []},
        {"target_tool": "expense.submit", "assertions": [{"type": "custom"}]},
        {"target_tool": "expense.submit", "assertions": [{"type": "argument_present"}]},
        {"target_tool": "expense.submit", "assertions": [{"type": "argument_one_of", "argument": "x"}]},
        {"target_tool": "expense.submit", "assertions": [{"type": "precondition_tool_succeeded"}]},
    ],
)
def test_guardrail_rejects_unsupported_or_incomplete_rules(meta: dict) -> None:
    with pytest.raises(HTTPException) as error:
        _validate_guardrail_meta(meta)
    assert error.value.status_code == 422
