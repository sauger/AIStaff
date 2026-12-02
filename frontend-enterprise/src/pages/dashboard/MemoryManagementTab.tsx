import { useCallback, useEffect, useState } from 'react';
import { api, TENANT_ID } from '@/api/client';
import { notify, Sheet, SheetContent, SheetHeader, SheetTitle } from '@/components/ui';
import type { EnterpriseAuthUser } from '@/auth';
import type { AgentProfileRead, KnowledgeBaseRead, MemoryRead } from '@/types';

type Track = '' | 'profile' | 'episodic';
type Page = { items: MemoryRead[]; total: number };
const PAGE_SIZE = 20;

export default function MemoryManagementTab({ currentUser, agent }: {
  currentUser?: EnterpriseAuthUser; agent?: AgentProfileRead | null;
}) {
  const admin = currentUser?.role === 'admin';
  const [track, setTrack] = useState<Track>('');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [rows, setRows] = useState<MemoryRead[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<MemoryRead | null>(null);
  const [creating, setCreating] = useState(false);
  const [content, setContent] = useState('');
  const [importance, setImportance] = useState(0.5);
  const [entities, setEntities] = useState('');
  const [saving, setSaving] = useState(false);
  const [promoting, setPromoting] = useState<MemoryRead | null>(null);
  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseRead[]>([]);
  const [knowledgeBaseId, setKnowledgeBaseId] = useState('');

  const load = useCallback(async () => {
    if (!agent?.id) return;
    setLoading(true);
    try {
      const params = new URLSearchParams({ offset: String(page * PAGE_SIZE), limit: String(PAGE_SIZE) });
      if (track) params.set('track', track);
      if (query.trim()) params.set('q', query.trim());
      const result = await api.get<Page>(`/api/agents/${encodeURIComponent(agent.id)}/memories?${params}`);
      setRows(result.items);
      setTotal(result.total);
    } catch (error) { notify.error(error instanceof Error ? error.message : '加载记忆失败'); }
    finally { setLoading(false); }
  }, [agent?.id, page, track, query]);

  useEffect(() => { void load(); }, [load]);

  function open(row: MemoryRead) {
    setSelected(row);
    setContent(row.content);
    setImportance(row.importance);
    setEntities((row.entity_keys || []).join('、'));
  }

  function openNew() {
    setSelected(null);
    setContent('');
    setImportance(0.5);
    setEntities('');
    setCreating(true);
  }

  async function save() {
    if ((!selected && !creating) || !content.trim()) return;
    setSaving(true);
    try {
      const payload = { content: content.trim(), importance,
        ...((creating || selected?.track === 'episodic')
          ? { entity_keys: entities.split(/[,，、\n]/).map((key) => key.trim()).filter(Boolean) } : {}),
      };
      if (creating) {
        await api.post(`/api/agents/${encodeURIComponent(agent?.id || '')}/memories`, payload);
      } else if (selected) {
        await api.patch(`/api/memories/${encodeURIComponent(selected.id)}`, payload);
      }
      notify.success(creating ? '工作情景已新增' : '记忆已保存');
      setSelected(null);
      setCreating(false);
      if (creating && (track !== 'episodic' || page !== 0 || query)) {
        setTrack('episodic');
        setPage(0);
        setQuery('');
      } else {
        await load();
      }
    } catch (error) { notify.error(error instanceof Error ? error.message : '保存失败'); }
    finally { setSaving(false); }
  }

  async function remove(row: MemoryRead) {
    if (!window.confirm(`确定删除这条记忆吗？\n${row.content.slice(0, 80)}`)) return;
    try {
      await api.delete(`/api/memories/${encodeURIComponent(row.id)}`);
      notify.success('记忆已删除');
      setSelected(null);
      await load();
    } catch (error) { notify.error(error instanceof Error ? error.message : '删除失败'); }
  }

  async function beginPromotion(row: MemoryRead) {
    setPromoting(row);
    try {
      const bases = await api.get<KnowledgeBaseRead[]>(`/api/enterprise/knowledge-bases?tenant_id=${TENANT_ID}&agent_id=${encodeURIComponent(agent?.id || '')}`);
      const available = bases.filter((base) => base.status === 'active');
      setKnowledgeBases(available);
      setKnowledgeBaseId(available[0]?.id || '');
    } catch (error) { notify.error(error instanceof Error ? error.message : '加载知识库失败'); }
  }

  async function promote() {
    if (!promoting || !knowledgeBaseId) return;
    setSaving(true);
    try {
      await api.post(`/api/memories/${encodeURIComponent(promoting.id)}/promote`, { knowledge_base_id: knowledgeBaseId });
      notify.success('已提交知识更新待审箱');
      setPromoting(null);
    } catch (error) { notify.error(error instanceof Error ? error.message : '晋升失败'); }
    finally { setSaving(false); }
  }

  const tabs: { value: Track; label: string }[] = admin ? [
    { value: '', label: '全部' }, { value: 'profile', label: '用户画像' }, { value: 'episodic', label: '工作情景' },
  ] : [{ value: '', label: '全部' }, { value: 'profile', label: '用户画像' }];

  return <section className="rounded-2xl border border-[#e3e7f1] bg-white p-6">
    <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
      <div className="flex gap-2" role="tablist" aria-label="记忆轨道">
        {tabs.map((tab) => <button key={tab.value} type="button" role="tab" aria-selected={track === tab.value}
          onClick={() => { setTrack(tab.value); setPage(0); }}
          className={`rounded-lg px-4 py-2 text-sm ${track === tab.value ? 'bg-[#e8f2ff] font-semibold text-[#1677ff]' : 'text-[#757f9c]'}`}>
          {tab.label}</button>)}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <input aria-label="搜索记忆" placeholder="搜索内容、供应商名或单号" value={query}
          onChange={(event) => { setQuery(event.target.value); setPage(0); }}
          className="h-10 min-w-[240px] rounded-lg border border-[#e3e7f1] px-3 text-sm outline-none focus:border-[#1677ff]" />
        {admin && <button type="button" onClick={openNew}
          className="h-10 rounded-lg bg-[#1677ff] px-4 text-sm font-medium text-white">新增工作情景</button>}
      </div>
    </div>
    <div className="overflow-x-auto">
      <table className="w-full min-w-[760px] text-left text-sm">
        <thead className="border-b bg-[#f7f8fa] text-[#757f9c]"><tr>
          <th className="p-3">轨道</th><th className="p-3">关联对象 / 实体</th><th className="p-3">内容摘要</th>
          <th className="p-3">重要度</th><th className="p-3">更新时间</th><th className="p-3">操作</th>
        </tr></thead>
        <tbody>{rows.map((row) => <tr key={row.id} className="border-b last:border-0 hover:bg-[#fafbfc]">
          <td className="p-3"><span className="rounded-full bg-[#eef3ff] px-2 py-1 text-xs text-[#4765a5]">
            {row.track === 'episodic' ? '工作情景' : '用户画像'}</span></td>
          <td className="max-w-[200px] p-3">{row.track === 'episodic' ? (row.entity_keys || []).join('、') || '—' : row.username || row.user_id}</td>
          <td className="max-w-[380px] cursor-pointer truncate p-3" title={row.content} onClick={() => open(row)}>{row.content}</td>
          <td className="p-3">{row.importance.toFixed(2)}</td>
          <td className="whitespace-nowrap p-3">{new Date(row.updated_at).toLocaleString('zh-CN')}</td>
          <td className="whitespace-nowrap p-3"><button className="mr-3 text-[#1677ff]" onClick={() => open(row)}>编辑</button>
            <button className="mr-3 text-red-600" onClick={() => void remove(row)}>删除</button>
            {admin && row.track === 'episodic' && <button className="text-[#138579]" onClick={() => void beginPromotion(row)}>晋升为知识</button>}
          </td>
        </tr>)}</tbody>
      </table>
      {!loading && rows.length === 0 && <div className="py-16 text-center text-[#858b9c]">暂无记忆记录</div>}
      {loading && <div className="py-8 text-center text-[#858b9c]">加载中...</div>}
    </div>
    {total > PAGE_SIZE && <div className="mt-4 flex items-center justify-end gap-3 text-sm">
      <button disabled={page === 0} onClick={() => setPage((value) => value - 1)}>上一页</button>
      <span>{page + 1} / {Math.ceil(total / PAGE_SIZE)}</span>
      <button disabled={(page + 1) * PAGE_SIZE >= total} onClick={() => setPage((value) => value + 1)}>下一页</button>
    </div>}
    <Sheet open={Boolean(selected) || creating} onOpenChange={(value) => { if (!value) { setSelected(null); setCreating(false); } }}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-[520px]" aria-describedby={undefined}>
        <SheetHeader><SheetTitle>{creating ? '新增工作情景' : '编辑记忆'}</SheetTitle></SheetHeader>
        {(selected || creating) && <div className="mt-7 space-y-5 text-sm">
          <div><label htmlFor="memory-content" className="mb-2 block font-medium">内容</label>
            <textarea id="memory-content" value={content} onChange={(event) => setContent(event.target.value)}
              className="min-h-44 w-full rounded-lg border border-[#e3e7f1] p-3" maxLength={1200} /></div>
          <div><label htmlFor="memory-importance" className="mb-2 block font-medium">重要度：{importance.toFixed(2)}</label>
            <input id="memory-importance" type="range" min="0" max="1" step="0.01" value={importance}
              onChange={(event) => setImportance(Number(event.target.value))} className="w-full" /></div>
          {(creating || selected?.track === 'episodic') && <div><label htmlFor="memory-entities" className="mb-2 block font-medium">实体标签</label>
            <input id="memory-entities" value={entities} onChange={(event) => setEntities(event.target.value)}
              placeholder="以逗号分隔" className="h-10 w-full rounded-lg border border-[#e3e7f1] px-3" /></div>}
          <div className="flex justify-end gap-3"><button onClick={() => { setSelected(null); setCreating(false); }}>取消</button>
            <button onClick={() => void save()} disabled={saving || !content.trim()} className="rounded-lg bg-[#1677ff] px-4 py-2 text-white">{creating ? '保存工作情景' : '保存'}</button></div>
        </div>}
      </SheetContent>
    </Sheet>
    <Sheet open={Boolean(promoting)} onOpenChange={(value) => !value && setPromoting(null)}>
      <SheetContent className="w-full sm:max-w-[440px]" aria-describedby={undefined}>
        <SheetHeader><SheetTitle>晋升为知识</SheetTitle></SheetHeader>
        <p className="mt-6 text-sm text-[#757f9c]">提交后进入知识更新待审箱，由管理员审批后生效。</p>
        <label htmlFor="promotion-kb" className="mt-6 block text-sm font-medium">目标知识库</label>
        <select id="promotion-kb" value={knowledgeBaseId} onChange={(event) => setKnowledgeBaseId(event.target.value)}
          className="mt-2 h-10 w-full rounded-lg border border-[#e3e7f1] px-3">
          {knowledgeBases.map((base) => <option key={base.id} value={base.id}>{base.name}</option>)}
        </select>
        {!knowledgeBases.length && <p className="mt-2 text-sm text-[#858b9c]">暂无可用知识库</p>}
        <button disabled={!knowledgeBaseId || saving} onClick={() => void promote()}
          className="mt-6 rounded-lg bg-[#138579] px-4 py-2 text-sm text-white disabled:opacity-50">提交待审</button>
      </SheetContent>
    </Sheet>
  </section>;
}
