import { useEffect, useMemo, useState } from 'react';
import { api, TENANT_ID } from '@/api/client';
import { ConfirmDialog } from '@/components/ConfirmDialog';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui';
import { Button } from '@/components/ui/button';
import { notify } from '@/components/ui/app-toast';
import type { KnowledgeConceptRead, KnowledgeDocumentRead, ToolRead } from '@/types';

const UNIT_TYPES = {
  business_rule: '业务规则', glossary: '术语口径', playbook: '操作指南',
  case: '异常案例', guardrail_rule: '红线规则',
} as const;
type UnitType = keyof typeof UNIT_TYPES;
type AssertionType = 'argument_present' | 'argument_one_of' | 'precondition_tool_succeeded';
type Assertion = { type: AssertionType; argument: string; value: string; required_argument: string; tool: string };
type Draft = {
  type: UnitType; title: string; summary: string; body: string; status: 'active' | 'draft' | 'deprecated';
  related: string[]; from: string; until: string; targetTool: string; assertions: Assertion[];
};
const EMPTY_ASSERTION: Assertion = { type: 'argument_present', argument: '', value: '', required_argument: '', tool: '' };
const EMPTY_DRAFT: Draft = {
  type: 'business_rule', title: '', summary: '', body: '', status: 'draft', related: [], from: '', until: '',
  targetTool: '', assertions: [],
};
const isUnit = (row: KnowledgeConceptRead): row is KnowledgeConceptRead & { concept_type: UnitType } => row.concept_type in UNIT_TYPES;
const stringValue = (value: unknown) => typeof value === 'string' ? value : '';
const bodyOf = (markdown: string) => markdown.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
const sourceLabel = (row: KnowledgeConceptRead) => {
  const kind = row.frontmatter.source_kind;
  if (kind === 'conversation' || kind === 'oral_correction' || kind === 'negative_feedback' || kind === 'memory_promotion') return '对话回流';
  if (kind === 'document' || kind === 'attachment_update' || row.document_id || row.source_refs.length) return '文档拆解';
  return '人工录入';
};
const sourceText = (source: Record<string, unknown>, documents: KnowledgeDocumentRead[]) => [
  source.filename || source.source_document || documents.find((item) => item.id === source.document_id)?.title || source.document_id,
  source.section_path || source.section_id,
  source.conversation_id || source.memory_id,
].filter(Boolean).join(' / ') || JSON.stringify(source);

export function KnowledgeUnitManager({ knowledgeBaseId, agentId, concepts, documents, canEdit, onChanged }: {
  knowledgeBaseId: string; agentId: string; concepts: KnowledgeConceptRead[]; documents: KnowledgeDocumentRead[];
  canEdit: boolean; onChanged: () => Promise<void>;
}) {
  const [typeFilter, setTypeFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<KnowledgeConceptRead | 'new' | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [tools, setTools] = useState<ToolRead[]>([]);
  const [saving, setSaving] = useState(false);
  const [deprecating, setDeprecating] = useState<KnowledgeConceptRead | null>(null);
  const units = useMemo(() => concepts.filter(isUnit), [concepts]);
  const filtered = useMemo(() => units.filter((row) =>
    (typeFilter === 'all' || row.concept_type === typeFilter)
    && (statusFilter === 'all' || row.status === statusFilter)
    && (!query.trim() || `${row.title} ${row.description || ''} ${bodyOf(row.content_md)}`.toLowerCase().includes(query.trim().toLowerCase()))
  ), [units, typeFilter, statusFilter, query]);
  const suffix = agentId ? `?agent_id=${encodeURIComponent(agentId)}` : '';

  useEffect(() => {
    if (!editing || draft.type !== 'guardrail_rule') return;
    let live = true;
    void api.get<ToolRead[]>(`/api/enterprise/tools?tenant_id=${TENANT_ID}${agentId ? `&agent_id=${encodeURIComponent(agentId)}` : ''}`)
      .then((rows) => { if (live) setTools(rows); })
      .catch(() => { if (live) notify.error('加载工具列表失败'); });
    return () => { live = false; };
  }, [editing, draft.type, agentId]);

  function openEditor(row: KnowledgeConceptRead | 'new') {
    setEditing(row);
    if (row === 'new') { setDraft({ ...EMPTY_DRAFT, related: [], assertions: [] }); return; }
    const meta = row.frontmatter.structured_meta as Record<string, unknown> | undefined;
    setDraft({
      type: row.concept_type as UnitType, title: row.title, summary: row.description || '', body: bodyOf(row.content_md),
      status: row.status as Draft['status'],
      related: Array.isArray(row.frontmatter.related_concept_ids) ? row.frontmatter.related_concept_ids.filter((id): id is string => typeof id === 'string') : [],
      from: stringValue(row.frontmatter.effective_from), until: stringValue(row.frontmatter.effective_until),
      targetTool: stringValue(meta?.target_tool),
      assertions: Array.isArray(meta?.assertions) ? meta.assertions.map((item) => ({ ...EMPTY_ASSERTION, ...item })) as Assertion[] : [],
    });
  }

  async function save() {
    if (!draft.title.trim() || !draft.summary.trim()) { notify.warning('请填写标题和一句话摘要'); return; }
    if (draft.from && draft.until && draft.from > draft.until) { notify.warning('结束时间不能早于开始时间'); return; }
    if (draft.type === 'guardrail_rule' && (!draft.targetTool || !draft.assertions.length || draft.assertions.some((rule) =>
      rule.type === 'argument_present' ? !rule.argument.trim() :
        rule.type === 'argument_one_of' ? !rule.argument.trim() || !rule.value.trim() || !rule.required_argument.trim() : !rule.tool.trim()
    ))) { notify.warning('请补全目标工具和断言规则'); return; }
    const id = editing === 'new' ? `units/${crypto.randomUUID()}` : (editing as KnowledgeConceptRead).concept_id;
    setSaving(true);
    try {
      await api.put(`/api/enterprise/knowledge-bases/${knowledgeBaseId}/units/${id}${suffix}`, {
        tenant_id: TENANT_ID, concept_type: draft.type, title: draft.title.trim(), summary: draft.summary.trim(),
        body_md: draft.body, status: draft.status, related_concept_ids: draft.related,
        effective_from: draft.from || null, effective_until: draft.until || null,
        structured_meta: draft.type === 'guardrail_rule' ? {
          target_tool: draft.targetTool,
          assertions: draft.assertions.map((rule) => rule.type === 'argument_present'
            ? { type: rule.type, argument: rule.argument.trim() }
            : rule.type === 'argument_one_of'
              ? { type: rule.type, argument: rule.argument.trim(), value: rule.value.trim(), required_argument: rule.required_argument.trim() }
              : { type: rule.type, tool: rule.tool.trim() }),
        } : {},
      });
      setEditing(null);
      await onChanged();
      notify.success('知识单元已保存');
    } catch (error) { notify.error(error instanceof Error ? error.message : '保存失败'); }
    finally { setSaving(false); }
  }

  async function deprecate() {
    if (!deprecating) return;
    setSaving(true);
    try {
      await api.post(`/api/enterprise/knowledge-bases/${knowledgeBaseId}/units/${deprecating.concept_id}/deprecate${suffix}`, { tenant_id: TENANT_ID });
      setDeprecating(null);
      await onChanged();
      notify.success('已设为废弃');
    } catch (error) { notify.error(error instanceof Error ? error.message : '废弃失败'); }
    finally { setSaving(false); }
  }

  const field = 'w-full rounded-[10px] border border-[#e3e7f1] bg-white px-3 py-2 text-[13px] outline-none focus:border-[#1a71ff]';
  return <section aria-label="知识单元管理" className="rounded-[16px] bg-white p-[18px]">
    <div className="flex flex-wrap items-center gap-3">
      <select aria-label="按类型筛选" className={field + ' max-w-[160px]'} value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)}>
        <option value="all">全部类型</option>{Object.entries(UNIT_TYPES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
      </select>
      <select aria-label="按状态筛选" className={field + ' max-w-[150px]'} value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
        <option value="all">全部状态</option><option value="active">生效中</option><option value="draft">草稿</option><option value="deprecated">已废弃</option>
      </select>
      <input aria-label="搜索知识单元" className={field + ' min-w-[200px] flex-1'} placeholder="搜索标题、摘要或正文" value={query} onChange={(e) => setQuery(e.target.value)} />
      {canEdit && <Button onClick={() => openEditor('new')}>新建知识单元</Button>}
    </div>
    <div className="mt-4 space-y-3">
      {filtered.length === 0 && <p className="py-10 text-center text-[13px] text-[#858b9c]">暂无符合条件的知识单元</p>}
      {filtered.map((row) => <article key={row.id} className="rounded-[12px] border border-[#eceef1] p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><h3 className="m-0 text-[15px] font-semibold">{row.title}</h3><span className="rounded bg-[#edf4ff] px-2 py-0.5 text-[11px] text-[#1a71ff]">{UNIT_TYPES[row.concept_type as UnitType]}</span></div>
            <p className="my-2 text-[13px] text-[#626a7b]">{row.description}</p>
            <div className="flex flex-wrap gap-2 text-[11px] text-[#858b9c]"><span>v{String(row.frontmatter.version || 1)}</span><span>{sourceLabel(row)}</span><span>{row.status === 'active' ? '生效中' : row.status === 'draft' ? '草稿' : '已废弃'}</span><span>更新于 {new Date(row.updated_at).toLocaleString()}</span></div>
          </div>
          {canEdit && <div className="flex gap-2"><Button variant="outline" size="sm" onClick={() => openEditor(row)}>编辑</Button>{row.status !== 'deprecated' && <Button variant="outline" size="sm" onClick={() => setDeprecating(row)}>设为废弃</Button>}</div>}
        </div>
      </article>)}
    </div>
    <Dialog open={editing !== null} onOpenChange={(open) => { if (!open && !saving) setEditing(null); }}>
      <DialogContent aria-describedby={undefined} className="!fixed !inset-y-0 !right-0 !left-auto !top-0 !h-dvh !w-full !max-w-[640px] !translate-x-0 !translate-y-0 overflow-y-auto rounded-none p-0">
        <DialogTitle className="border-b px-6 py-5 text-[17px]">{editing === 'new' ? '新建知识单元' : '编辑知识单元'}</DialogTitle>
        <div className="space-y-5 px-6 py-5 text-[13px]">
          <label className="block">类型<select className={field + ' mt-2'} value={draft.type} onChange={(e) => setDraft({ ...draft, type: e.target.value as UnitType, assertions: [], targetTool: '' })}>{Object.entries(UNIT_TYPES).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
          <label className="block">标题（必填）<input className={field + ' mt-2'} maxLength={200} value={draft.title} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label>
          <label className="block">一句话摘要（必填）<textarea className={field + ' mt-2'} maxLength={150} rows={3} value={draft.summary} onChange={(e) => setDraft({ ...draft, summary: e.target.value })} /><span className="block text-right text-[#858b9c]">{draft.summary.length}/150</span><span className="text-[#858b9c]">员工每轮对话预唤醒先读这句，请写清核心结论</span></label>
          <label className="block">正文（Markdown）<textarea className={field + ' mt-2 font-mono'} rows={10} value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} /></label>
          <fieldset><legend>关联知识单元</legend><div className="mt-2 max-h-36 space-y-1 overflow-y-auto rounded border p-2">{units.filter((row) => row.concept_id !== (editing === 'new' ? '' : editing?.concept_id)).map((row) => <label key={row.id} className="flex gap-2"><input type="checkbox" checked={draft.related.includes(row.concept_id)} onChange={(e) => setDraft({ ...draft, related: e.target.checked ? [...draft.related, row.concept_id] : draft.related.filter((id) => id !== row.concept_id) })} />{row.title}</label>)}{units.length === 0 && <span className="text-[#858b9c]">暂无可关联的知识单元</span>}</div></fieldset>
          <div className="grid grid-cols-2 gap-3"><label>生效时间<input type="datetime-local" className={field + ' mt-2'} value={draft.from} onChange={(e) => setDraft({ ...draft, from: e.target.value })} /></label><label>结束时间<input type="datetime-local" className={field + ' mt-2'} value={draft.until} onChange={(e) => setDraft({ ...draft, until: e.target.value })} /></label></div>
          <label className="block">状态<select className={field + ' mt-2'} value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value as Draft['status'] })}><option value="draft">草稿</option><option value="active">生效中</option><option value="deprecated">已废弃</option></select></label>
          {draft.type === 'guardrail_rule' && <fieldset className="space-y-3 rounded border p-3"><legend>红线规则</legend><label className="block">目标工具<select className={field + ' mt-2'} value={draft.targetTool} onChange={(e) => setDraft({ ...draft, targetTool: e.target.value })}><option value="">选择工具</option>{tools.map((tool) => <option key={tool.id} value={tool.name}>{tool.display_name || tool.name}</option>)}</select></label>
            {draft.assertions.map((rule, index) => <div key={index} className="space-y-2 rounded bg-[#f8f9fb] p-3"><div className="flex gap-2"><select aria-label="断言类型" className={field} value={rule.type} onChange={(e) => setDraft({ ...draft, assertions: draft.assertions.map((item, i) => i === index ? { ...EMPTY_ASSERTION, type: e.target.value as AssertionType } : item) })}><option value="argument_present">必填参数非空</option><option value="argument_one_of">条件触发附加必填参数</option><option value="precondition_tool_succeeded">前置工具必须先成功</option></select><Button variant="outline" size="sm" onClick={() => setDraft({ ...draft, assertions: draft.assertions.filter((_, i) => i !== index) })}>移除</Button></div>
              {(rule.type === 'argument_present' || rule.type === 'argument_one_of') && <input aria-label="参数名" className={field} placeholder="参数名" value={rule.argument} onChange={(e) => setDraft({ ...draft, assertions: draft.assertions.map((item, i) => i === index ? { ...item, argument: e.target.value } : item) })} />}
              {rule.type === 'argument_one_of' && <><input aria-label="触发值" className={field} placeholder="触发值" value={rule.value} onChange={(e) => setDraft({ ...draft, assertions: draft.assertions.map((item, i) => i === index ? { ...item, value: e.target.value } : item) })} /><input aria-label="附加必填参数" className={field} placeholder="附加必填参数" value={rule.required_argument} onChange={(e) => setDraft({ ...draft, assertions: draft.assertions.map((item, i) => i === index ? { ...item, required_argument: e.target.value } : item) })} /></>}
              {rule.type === 'precondition_tool_succeeded' && <select aria-label="前置工具" className={field} value={rule.tool} onChange={(e) => setDraft({ ...draft, assertions: draft.assertions.map((item, i) => i === index ? { ...item, tool: e.target.value } : item) })}><option value="">选择前置工具</option>{tools.map((tool) => <option key={tool.id} value={tool.name}>{tool.display_name || tool.name}</option>)}</select>}
            </div>)}<Button variant="outline" size="sm" onClick={() => setDraft({ ...draft, assertions: [...draft.assertions, { ...EMPTY_ASSERTION }] })}>添加断言规则</Button></fieldset>}
          <section className="rounded bg-[#f8f9fb] p-3"><h4 className="my-0 mb-2 font-semibold">溯源（只读）</h4>{editing !== 'new' && editing?.source_refs.length ? editing.source_refs.map((ref, index) => <p key={index} className="my-1 break-all text-[#626a7b]">{sourceText(ref, documents)}</p>) : <p className="my-0 text-[#858b9c]">人工录入，暂无来源记录</p>}</section>
        </div>
        <div className="sticky bottom-0 flex justify-end gap-2 border-t bg-white px-6 py-4"><Button variant="outline" disabled={saving} onClick={() => setEditing(null)}>取消</Button><Button disabled={saving} onClick={() => void save()}>保存</Button></div>
      </DialogContent>
    </Dialog>
    <ConfirmDialog open={deprecating !== null} onOpenChange={(open) => { if (!open) setDeprecating(null); }} title="确认设为废弃？" description="知识单元将保留历史记录，但不再被检索召回。" confirmText="设为废弃" loading={saving} onConfirm={() => void deprecate()} />
  </section>;
}
