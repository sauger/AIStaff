import { useCallback, useEffect, useState } from 'react';
import { api, TENANT_ID } from '@/api/client';
import { notify } from '@/components/ui/app-toast';

type UnitDraft = {
  tenant_id: string; concept_type: string; title: string; summary: string; body_md: string;
  related_concept_ids?: string[]; effective_from?: string | null; effective_until?: string | null;
  structured_meta?: Record<string, unknown>; status?: string;
};
type Proposal = {
  id: string; knowledge_base_name: string; source_kind: string; title: string;
  proposed_action: string; proposed_units: UnitDraft[]; old_unit: {
    title: string; description: string | null; content_md: string; frontmatter: Record<string, unknown>;
  } | null; conflict_diff: { field?: string; old?: unknown; new?: unknown }[];
  source_ref: Record<string, unknown>; context: Record<string, unknown>; submitter: string;
  status: string; rejection_reason: string | null; created_at: string;
};
type ListResult = { items: Proposal[]; pending_count: number; total: number };
const SOURCE_LABELS: Record<string, string> = {
  oral_correction: '口头纠错', negative_feedback: '点踩缺口', memory_promotion: '记忆晋升', attachment_update: '附件更新',
};
const STATUS_LABELS: Record<string, string> = { pending: '待处理', approved: '已批准', rejected: '已拒绝' };
const FIELD_LABELS: Record<string, string> = { title: '标题', summary: '摘要', body_md: '正文', content_md: '正文' };
const bodyOf = (value: string) => value.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
const dateOf = (value: string) => new Date(value).toLocaleString('zh-CN');
const asText = (value: unknown) => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value);

export default function KnowledgeReviewPage({ canApprove }: { canApprove: boolean }) {
  const [source, setSource] = useState('');
  const [status, setStatus] = useState('pending');
  const [conflictsOnly, setConflictsOnly] = useState(false);
  const [items, setItems] = useState<Proposal[]>([]);
  const [selectedId, setSelectedId] = useState('');
  const [pendingCount, setPendingCount] = useState(0);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState<UnitDraft | null>(null);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState('');

  const load = useCallback(async () => {
    if (!canApprove) { setLoading(false); return; }
    setLoading(true);
    try {
      const params = new URLSearchParams({ status, limit: '200' });
      if (source) params.set('source_kind', source);
      if (conflictsOnly) params.set('has_conflict', 'true');
      const result = await api.get<ListResult>(`/api/knowledge/proposals?${params}`);
      setItems(result.items);
      setPendingCount(result.pending_count);
      setSelectedId((current) => result.items.some((item) => item.id === current) ? current : result.items[0]?.id || '');
    } catch (error) { notify.error(error instanceof Error ? error.message : '加载待审箱失败'); }
    finally { setLoading(false); }
  }, [source, status, conflictsOnly, canApprove]);

  useEffect(() => { void load(); }, [load]);
  const selected = items.find((item) => item.id === selectedId);
  const proposed = selected?.proposed_units[0];

  async function decide(action: 'approve' | 'reject', edited?: UnitDraft) {
    if (!selected) return;
    setBusy(true);
    try {
      await api.post(`/api/knowledge/proposals/${selected.id}/${action}`, action === 'approve'
        ? { edited_units: edited ? [{ ...edited, tenant_id: TENANT_ID }] : null }
        : { reason: reason.trim() || null });
      notify.success(action === 'approve' ? '已批准生效' : '已拒绝提案');
      setEditing(false); setRejecting(false); setReason('');
      window.dispatchEvent(new Event('knowledge-review-changed'));
      await load();
    } catch (error) { notify.error(error instanceof Error ? error.message : '操作失败'); }
    finally { setBusy(false); }
  }

  const inputClass = 'w-full rounded-xl border border-[#e3e7f1] bg-white px-3 py-2 text-sm outline-none focus:border-[#1677ff]';
  return <main className="min-h-full bg-[#fafbfc] px-6 py-7 text-[#263044] lg:px-10">
    <div className="mb-6 flex items-center justify-between">
      <div><div className="text-xs text-[#8791a4]">知识库 / 更新待审箱</div><h1 className="mt-2 text-2xl font-semibold">知识更新待审箱</h1></div>
      <span className="rounded-full bg-amber-100 px-3 py-1 text-sm font-medium text-amber-800">待处理 {pendingCount}</span>
    </div>
    {!canApprove ? <div className="rounded-2xl bg-white p-10 text-center text-[#7c879a]">仅平台管理员可以查看知识更新提案。</div> : <>
      <div className="mb-5 flex flex-wrap items-center gap-3 rounded-2xl border border-[#e8ebf2] bg-white p-4">
        <label className="text-sm">来源 <select aria-label="来源筛选" className="ml-2 rounded-lg border border-[#e3e7f1] px-3 py-2" value={source} onChange={(event) => setSource(event.target.value)}>
          <option value="">全部</option>{Object.entries(SOURCE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select></label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={conflictsOnly} onChange={(event) => setConflictsOnly(event.target.checked)} />仅看有冲突</label>
        <div role="tablist" aria-label="提案状态" className="ml-auto flex gap-1 rounded-xl bg-[#f5f7fa] p-1">{Object.entries(STATUS_LABELS).map(([value, label]) => <button key={value} type="button" role="tab" aria-selected={status === value} onClick={() => setStatus(value)} className={`rounded-lg px-4 py-2 text-sm ${status === value ? 'bg-white font-semibold text-[#1677ff] shadow-sm' : 'text-[#758198]'}`}>{label}</button>)}</div>
      </div>
      <div className="grid min-h-[570px] gap-4 lg:grid-cols-[340px_minmax(0,1fr)]">
        <section aria-label="提案列表" className="rounded-2xl border border-[#e8ebf2] bg-white p-3">
          {loading ? <p className="p-8 text-center text-sm text-[#8892a3]">正在加载…</p> : items.length === 0 ? <div className="p-10 text-center text-sm text-[#8892a3]">{status === 'pending' ? '暂无待审提案，所有更新都已处理。' : `暂无${STATUS_LABELS[status]}提案。`}</div> : <div className="space-y-2">{items.map((item) => <button key={item.id} type="button" onClick={() => setSelectedId(item.id)} className={`w-full rounded-xl border p-4 text-left transition-colors ${selectedId === item.id ? 'border-[#94bfff] bg-[#eff6ff]' : 'border-[#edf0f5] hover:bg-[#f8fafc]'}`}>
            <div className="mb-2 flex gap-2 text-xs"><span className="rounded bg-[#eef2ff] px-2 py-1 text-[#5264a3]">{SOURCE_LABELS[item.source_kind] || item.source_kind}</span>{item.conflict_diff.length > 0 && <span className="rounded bg-amber-100 px-2 py-1 text-amber-800">有冲突</span>}</div>
            <div className="font-semibold">{item.title}</div><div className="mt-2 text-xs text-[#7d899b]">{item.knowledge_base_name} · {dateOf(item.created_at)}</div>
          </button>)}</div>}
        </section>
        <section aria-label="提案详情" className="flex min-w-0 flex-col rounded-2xl border border-[#e8ebf2] bg-white p-6">
          {!selected || !proposed ? <div className="m-auto text-sm text-[#8892a3]">选择左侧提案查看详情</div> : <>
            <div className="border-b border-[#edf0f5] pb-5"><div className="text-xs text-[#8892a3]">目标知识库 · {selected.knowledge_base_name}</div><h2 className="mt-2 text-xl font-semibold">{selected.title}</h2><p className="mt-2 text-sm text-[#69768a]">建议动作：{selected.proposed_action === 'update' ? '覆盖旧规' : '新增规则'} · 提出人：{selected.submitter} · {dateOf(selected.created_at)}</p>
              <details className="mt-4 rounded-xl bg-[#f8fafc] p-3 text-sm"><summary className="cursor-pointer font-medium">查看原始上下文</summary><div className="mt-3 space-y-2 whitespace-pre-wrap text-[#627087]">{Object.entries(selected.context).map(([key, value]) => <p key={key}>{key === 'question' ? '原始提问' : key === 'answer' ? '原始回答' : key}：{asText(value)}</p>)}{Object.entries(selected.source_ref).map(([key, value]) => <p key={key}>{key}：{asText(value)}</p>)}{!Object.keys(selected.context).length && !Object.keys(selected.source_ref).length && '暂无原始上下文'}</div></details>
            </div>
            {selected.conflict_diff.length > 0 && selected.old_unit ? <div className="mt-5 grid gap-4 md:grid-cols-2"><article className="rounded-xl border border-red-100 bg-red-50/50 p-4"><h3 className="mb-3 font-semibold text-red-800">当前生效旧规则</h3><p className="font-medium">{selected.old_unit.title}</p><p className="mt-2 text-sm">{selected.old_unit.description}</p><div className="mt-4 whitespace-pre-wrap text-sm">{bodyOf(selected.old_unit.content_md)}</div></article><article className="rounded-xl border border-green-100 bg-green-50/50 p-4"><h3 className="mb-3 font-semibold text-green-800">新提案内容</h3><p className="font-medium">{proposed.title}</p><p className="mt-2 text-sm">{proposed.summary}</p><div className="mt-4 whitespace-pre-wrap text-sm">{proposed.body_md}</div></article></div> : <article className="mt-5 rounded-xl border border-[#e8ebf2] p-5"><h3 className="font-semibold">{proposed.title}</h3><p className="mt-2 text-sm text-[#66748a]">{proposed.summary}</p><div className="mt-5 whitespace-pre-wrap text-sm">{proposed.body_md}</div></article>}
            {selected.conflict_diff.length > 0 && <div className="mt-4 space-y-2"><h3 className="text-sm font-semibold">关键差异</h3>{selected.conflict_diff.map((diff, index) => <div key={index} className="grid gap-2 text-sm md:grid-cols-2"><div className="rounded-lg bg-red-50 p-3"><span className="font-semibold">{FIELD_LABELS[diff.field || ''] || diff.field || '旧值'}</span>：{asText(diff.old)}</div><div className="rounded-lg bg-green-50 p-3"><span className="font-semibold">新值</span>：{asText(diff.new)}</div></div>)}</div>}
            {selected.status === 'rejected' && selected.rejection_reason && <p className="mt-4 text-sm text-[#7c879a]">拒绝原因：{selected.rejection_reason}</p>}
            {selected.status === 'pending' && canApprove && <div className="mt-auto flex flex-wrap justify-end gap-3 border-t border-[#edf0f5] pt-5"><button type="button" className="rounded-lg border px-4 py-2 text-sm" onClick={() => { setEditDraft({ ...proposed }); setEditing(true); }}>编辑后再批</button><button type="button" className="rounded-lg border border-red-200 px-4 py-2 text-sm text-red-700" onClick={() => setRejecting(true)}>拒绝</button><button type="button" disabled={busy} className="rounded-lg bg-[#1677ff] px-4 py-2 text-sm text-white disabled:opacity-50" onClick={() => void decide('approve')}>批准生效</button></div>}
          </>}
        </section>
      </div>
    </>}
    {editing && editDraft && <div role="dialog" aria-modal="true" aria-label="编辑后再批" className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4"><div className="w-full max-w-2xl rounded-2xl bg-white p-6 shadow-xl"><h2 className="text-lg font-semibold">编辑后再批</h2><div className="mt-4 space-y-3"><label className="block text-sm">标题<input className={inputClass} maxLength={200} value={editDraft.title} onChange={(event) => setEditDraft({ ...editDraft, title: event.target.value })} /></label><label className="block text-sm">一句话摘要（{editDraft.summary.length}/150）<textarea className={inputClass} maxLength={150} value={editDraft.summary} onChange={(event) => setEditDraft({ ...editDraft, summary: event.target.value })} /></label><label className="block text-sm">正文（Markdown）<textarea className={`${inputClass} min-h-40`} value={editDraft.body_md} onChange={(event) => setEditDraft({ ...editDraft, body_md: event.target.value })} /></label></div><div className="mt-5 flex justify-end gap-3"><button type="button" onClick={() => setEditing(false)}>取消</button><button type="button" disabled={busy || !editDraft.title.trim() || !editDraft.summary.trim()} className="rounded-lg bg-[#1677ff] px-4 py-2 text-white disabled:opacity-50" onClick={() => void decide('approve', editDraft)}>提交批准</button></div></div></div>}
    {rejecting && <div role="dialog" aria-modal="true" aria-label="拒绝提案" className="fixed inset-0 z-50 grid place-items-center bg-black/40 p-4"><div className="w-full max-w-md rounded-2xl bg-white p-6 shadow-xl"><h2 className="text-lg font-semibold">拒绝提案</h2><label className="mt-4 block text-sm">原因（选填）<textarea className={`${inputClass} mt-2`} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} /></label><div className="mt-5 flex justify-end gap-3"><button type="button" onClick={() => setRejecting(false)}>取消</button><button type="button" disabled={busy} className="rounded-lg bg-red-600 px-4 py-2 text-white disabled:opacity-50" onClick={() => void decide('reject')}>确认拒绝</button></div></div></div>}
  </main>;
}
