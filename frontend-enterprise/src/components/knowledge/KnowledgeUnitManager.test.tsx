// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KnowledgeConceptRead } from '@/types';
import { KnowledgeUnitManager } from './KnowledgeUnitManager';

const mocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ api: mocks, TENANT_ID: 'tenant_test' }));
vi.mock('@/components/ui/app-toast', () => ({ notify: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));

const unit = (title: string, status = 'active'): KnowledgeConceptRead => ({
  id: title, tenant_id: 'tenant_test', knowledge_base_id: 'kb-1', concept_id: `units/${title}`,
  concept_type: 'business_rule', title, description: `${title}摘要`, content_md: `---\ntitle: ${title}\n---\n正文`,
  frontmatter: { version: 2, source_kind: 'document' }, links: [], citations: [],
  source_refs: [{ filename: '政策.md', section_path: '第一章' }], status,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-02T00:00:00Z',
});

beforeEach(() => {
  mocks.get.mockReset().mockResolvedValue([{ id: 'tool-1', name: 'expense.submit', display_name: '提交报销' }]);
  mocks.put.mockReset().mockResolvedValue({});
  mocks.post.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

it('filters units and deprecates only after confirmation', async () => {
  const user = userEvent.setup();
  const onChanged = vi.fn().mockResolvedValue(undefined);
  render(<KnowledgeUnitManager knowledgeBaseId="kb-1" agentId="" concepts={[unit('请假规则'), unit('报销规则', 'draft')]} documents={[]} canEdit onChanged={onChanged} />);
  await user.selectOptions(screen.getByRole('combobox', { name: '按状态筛选' }), 'active');
  expect(screen.getByText('请假规则')).toBeTruthy();
  expect(screen.queryByText('报销规则')).toBeNull();
  await user.click(screen.getByRole('button', { name: '设为废弃' }));
  expect(mocks.post).not.toHaveBeenCalled();
  await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: '设为废弃' }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(
    '/api/enterprise/knowledge-bases/kb-1/units/units/请假规则/deprecate', { tenant_id: 'tenant_test' },
  ));
  expect(onChanged).toHaveBeenCalledOnce();
});

it('shows document and section provenance as read only', async () => {
  const user = userEvent.setup();
  render(<KnowledgeUnitManager knowledgeBaseId="kb-1" agentId="" concepts={[unit('请假规则')]} documents={[]} canEdit onChanged={vi.fn()} />);
  await user.click(screen.getByRole('button', { name: '编辑' }));
  expect(screen.getByText('政策.md / 第一章')).toBeTruthy();
  expect(screen.getByText('溯源（只读）')).toBeTruthy();
});

it('saves a guardrail with only the selected assertion fields', async () => {
  const user = userEvent.setup();
  render(<KnowledgeUnitManager knowledgeBaseId="kb-1" agentId="" concepts={[]} documents={[]} canEdit onChanged={vi.fn().mockResolvedValue(undefined)} />);
  await user.click(screen.getByRole('button', { name: '新建知识单元' }));
  await user.selectOptions(screen.getByRole('combobox', { name: '类型' }), 'guardrail_rule');
  await user.type(screen.getByRole('textbox', { name: '标题（必填）' }), '报销红线');
  await user.type(screen.getByRole('textbox', { name: /一句话摘要/ }), '提交报销时必须提供员工编号');
  await waitFor(() => expect(screen.getByRole('option', { name: '提交报销' })).toBeTruthy());
  await user.selectOptions(screen.getByRole('combobox', { name: '目标工具' }), 'expense.submit');
  await user.click(screen.getByRole('button', { name: '添加断言规则' }));
  await user.type(screen.getByRole('textbox', { name: '参数名' }), 'employee_id');
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(mocks.put).toHaveBeenCalledOnce());
  expect(mocks.put.mock.calls[0][1].structured_meta).toEqual({
    target_tool: 'expense.submit', assertions: [{ type: 'argument_present', argument: 'employee_id' }],
  });
});
