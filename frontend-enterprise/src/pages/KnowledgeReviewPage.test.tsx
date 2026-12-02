// @vitest-environment jsdom

import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import KnowledgeReviewPage from './KnowledgeReviewPage';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ api: mocks, TENANT_ID: 'tenant_test' }));
vi.mock('@/components/ui/app-toast', () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const proposal = {
  id: 'p1', knowledge_base_name: '财务制度', source_kind: 'oral_correction', title: '报销限额修订',
  proposed_action: 'update', proposed_units: [{ tenant_id: 'tenant_test', concept_type: 'business_rule', title: '报销限额', summary: '不得超过三万元', body_md: '30000 元' }],
  old_unit: { title: '报销限额', description: '不得超过五万元', content_md: '50000 元', frontmatter: { version: 2 } },
  conflict_diff: [{ field: 'summary', old: '五万元', new: '三万元' }],
  source_ref: { conversation_id: 'c1' }, context: { question: '报销上限多少？', answer: '五万元' },
  submitter: '张三', status: 'pending', rejection_reason: null, created_at: '2026-12-01T00:00:00Z',
};

beforeEach(() => {
  mocks.get.mockReset().mockResolvedValue({ items: [proposal], pending_count: 1, total: 1 });
  mocks.post.mockReset().mockResolvedValue({});
});
afterEach(cleanup);

it('shows conflict comparison and approves an edited proposal', async () => {
  const user = userEvent.setup();
  render(<KnowledgeReviewPage canApprove />);
  expect(await screen.findByText('当前生效旧规则')).toBeTruthy();
  expect(screen.getByText('新提案内容')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: '编辑后再批' }));
  const dialog = screen.getByRole('dialog', { name: '编辑后再批' });
  await user.clear(within(dialog).getByRole('textbox', { name: /一句话摘要/ }));
  await user.type(within(dialog).getByRole('textbox', { name: /一句话摘要/ }), '单笔不得超过三万元');
  await user.click(within(dialog).getByRole('button', { name: '提交批准' }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/knowledge/proposals/p1/approve', expect.objectContaining({
    edited_units: [expect.objectContaining({ summary: '单笔不得超过三万元' })],
  })));
});

it('hides decisions without approval permission', () => {
  render(<KnowledgeReviewPage canApprove={false} />);
  expect(screen.getByText('仅平台管理员可以查看知识更新提案。')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '批准生效' })).toBeNull();
  expect(mocks.get).not.toHaveBeenCalled();
});
