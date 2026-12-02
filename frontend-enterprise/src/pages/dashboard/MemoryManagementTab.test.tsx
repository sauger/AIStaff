// @vitest-environment jsdom

import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import MemoryManagementTab from './MemoryManagementTab';

const mocks = vi.hoisted(() => ({ get: vi.fn(), patch: vi.fn(), delete: vi.fn(), post: vi.fn() }));
vi.mock('@/api/client', () => ({ api: mocks, TENANT_ID: 'tenant_test' }));

const agent = { id: 'agent-1', tenant_id: 'tenant_test', name: '小艾', is_overall: false,
  status: 'active', metadata: {}, resources: [], created_at: '', updated_at: '' };
const profile = { id: 'p1', user_id: 'owner', username: '老李', kind: 'profile', track: 'profile',
  content: '爱看表格', importance: 0.7, entity_keys: [], updated_at: '2026-12-02T00:00:00Z' };
const episodic = { ...profile, id: 'e1', track: 'episodic', content: '小王入场缺社保截图',
  entity_keys: ['小王'] };

beforeEach(() => {
  mocks.get.mockReset().mockImplementation((url: string) => url.includes('knowledge-bases')
    ? Promise.resolve([{ id: 'kb1', name: '流程库', status: 'active' }])
    : Promise.resolve({ items: [profile, episodic], total: 2 }));
  mocks.patch.mockReset().mockResolvedValue({});
  mocks.delete.mockReset().mockResolvedValue({});
  mocks.post.mockReset().mockResolvedValue({});
  vi.stubGlobal('confirm', vi.fn(() => true));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('shows both tracks to an administrator and submits an episodic promotion', async () => {
  const user = userEvent.setup();
  render(<MemoryManagementTab currentUser={{ id: 'admin', username: 'admin', role: 'admin', tenant_id: 'tenant_test' }} agent={agent} />);
  expect(await screen.findByText('小王入场缺社保截图')).toBeTruthy();
  expect(screen.getByRole('tab', { name: '工作情景' })).toBeTruthy();
  expect(screen.getAllByRole('button', { name: '晋升为知识' })).toHaveLength(1);
  await user.click(screen.getByRole('button', { name: '晋升为知识' }));
  await user.click(await screen.findByRole('button', { name: '提交待审' }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/memories/e1/promote', { knowledge_base_id: 'kb1' }));
});

it('hides episodic actions for a member and saves one profile memory', async () => {
  const user = userEvent.setup();
  mocks.get.mockResolvedValue({ items: [profile], total: 1 });
  render(<MemoryManagementTab currentUser={{ id: 'owner', username: 'owner', role: 'member', tenant_id: 'tenant_test' }} agent={agent} />);
  expect(await screen.findByText('爱看表格')).toBeTruthy();
  expect(screen.queryByRole('tab', { name: '工作情景' })).toBeNull();
  expect(screen.queryByRole('button', { name: '晋升为知识' })).toBeNull();
  await user.click(screen.getByRole('button', { name: '编辑' }));
  await user.clear(screen.getByRole('textbox', { name: '内容' }));
  await user.type(screen.getByRole('textbox', { name: '内容' }), '喜欢表格');
  await user.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(mocks.patch).toHaveBeenCalledWith('/api/memories/p1', expect.objectContaining({ content: '喜欢表格' })));
});

it('lets an administrator add a work situation', async () => {
  const user = userEvent.setup();
  render(<MemoryManagementTab currentUser={{ id: 'admin', username: 'admin', role: 'admin', tenant_id: 'tenant_test' }} agent={agent} />);
  await user.click(await screen.findByRole('button', { name: '新增工作情景' }));
  await user.type(screen.getByRole('textbox', { name: '内容' }), '供应商小王缺社保截图');
  await user.type(screen.getByRole('textbox', { name: '实体标签' }), '小王');
  await user.click(screen.getByRole('button', { name: '保存工作情景' }));
  await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/agents/agent-1/memories', {
    content: '供应商小王缺社保截图', importance: 0.5, entity_keys: ['小王'],
  }));
});
