"""A named component must not degrade into the four-module template."""

from __future__ import annotations

from app.workflow_packs.screen.plan import build_requested_chart_plan


def _field(field_id: str, name: str, role: str, kind: str) -> dict:
    return {"fieldId": field_id, "displayName": name, "role": role, "type": kind}


ERP = {
    "name": "ERP 项目经营数据",
    "slug": "erp_projects",
    "fields": [
        _field("fld_project_id", "项目ID", "dimension", "text"),
        _field("fld_project_name", "项目名称", "dimension", "text"),
        _field("fld_dept_name", "部门", "dimension", "text"),
        _field("fld_project_stage", "阶段", "dimension", "text"),
        _field("fld_plan_start_date", "计划开始日期", "dimension", "text"),
        _field("fld_plan_end_date", "计划结束日期", "dimension", "text"),
        _field("fld_contract_amount", "合同额", "measure", "number"),
        _field("fld_progress_percent", "进度", "measure", "number"),
    ],
}

OPS = {
    "name": "全国运营 · 阶段分布",
    "slug": "ops_stages",
    "fields": [
        _field("fld_stage", "阶段", "dimension", "text"),
        _field("fld_count", "项目数", "measure", "number"),
    ],
}


def test_line_request_counts_projects_along_the_date_axis() -> None:
    slot, notes, sources = build_requested_chart_plan(
        user_message="新增一个项目启动/完成趋势折线图", datasets=[ERP]
    )
    assert slot is not None
    assert slot["chartType"] == "line"
    assert slot["dimensions"] == ["计划开始日期"]
    assert slot["measures"] == ["项目ID"]
    assert slot["measureAggregations"] == ["count"]
    assert slot["seriesNames"] == ["项目数"]
    assert sources == ["erp_projects"]
    assert any("计划开始日期" in note for note in notes)


def test_pie_for_project_count_uses_the_dataset_that_has_the_measure() -> None:
    slot, _notes, sources = build_requested_chart_plan(
        user_message="新增一个饼图：按阶段看项目数", datasets=[ERP, OPS]
    )
    assert slot is not None
    assert slot["datasetSlug"] == "ops_stages"
    assert slot["dimensions"] == ["阶段"]
    assert slot["measures"] == ["项目数"]
    assert sources == ["ops_stages"]


def test_named_chart_without_date_field_stays_one_slot() -> None:
    slot, notes, _sources = build_requested_chart_plan(
        user_message="新增一个趋势折线图：按阶段", datasets=[OPS]
    )
    assert slot is not None
    assert slot["chartType"] == "line"
    assert slot["dimensions"] == ["阶段"]
    assert any("日期" in note for note in notes)


def test_no_dataset_returns_an_explanation_instead_of_a_template() -> None:
    slot, notes, sources = build_requested_chart_plan(
        user_message="新增一个折线图", datasets=[]
    )
    assert slot is None
    assert sources == []
    assert notes


def test_explicit_chart_without_append_also_skips_the_four_module_default() -> None:
    from app.workflow_packs.screen.plan import build_screen_plan_draft

    draft = build_screen_plan_draft(
        user_message="生成一个项目启动/完成趋势折线图",
        turn_context=None,
        bind={},
        catalog={"datasets": [ERP]},
    )

    assert draft.get("append") is not True
    assert len(draft["slots"]) == 1
    assert draft["slots"][0]["chartType"] == "line"
    assert draft["slots"][0]["dimensions"] == ["计划开始日期"]


def test_explicit_chart_without_usable_fields_leaves_an_empty_plan() -> None:
    from app.workflow_packs.screen.plan import build_screen_plan_draft

    draft = build_screen_plan_draft(
        user_message="生成一个饼图",
        turn_context=None,
        bind={},
        catalog={"datasets": [{"name": "只有文字", "slug": "text_only", "fields": [
            _field("fld_name", "名称", "dimension", "text"),
        ]}]},
    )

    assert draft.get("slots") in (None, [])
    assert any("字段" in note for note in draft.get("assumptions") or [])
