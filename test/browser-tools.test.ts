import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { defaultConfig, getConfig, initConfigPath, saveConfig } from '../src/main/config.js';
import { initDurableStore, readDurable, writeDurableNow, resetDurableForTests } from '../src/main/durable.js';
import { makeTempDir, removeTempDir } from './helpers.js';

const m = vi.hoisted(() => ({
  folder: { real: '', virtual: '/work' },
  session: { id: 'browser-session', conversationId: 'browser-chat', projectId: '9a13679b-9c2a-4a65-a787-37c3a9ed7abc', origin: { kind: 'desktop' } },
  final: null as null | { messageId: string; text: string }, blocked: false,
  enqueue: vi.fn(async (_input: unknown) => undefined), note: vi.fn(async () => undefined)
}));
vi.mock('../src/main/session/store.js', () => ({ getSession: async () => m.session,
  readCompletedFinal: async () => m.final, conversationWasSuperseded: async () => false }));
vi.mock('../src/main/projects.js', () => ({ getSessionProject: async () => m.folder, sessionSecretsShieldOff: async () => false }));
vi.mock('../src/main/session/blocked-chats.js', () => ({ isChatBlocked: () => m.blocked }));
vi.mock('../src/main/session/input.js', () => ({ enqueueInput: m.enqueue }));
vi.mock('../src/main/session/recorder.js', () => ({ recordNote: m.note }));
import { acceptBrowserToolReply, browserToolInstructions, browserToolResultCurrent, parseBrowserToolRequest, setBrowserToolsConnected } from '../src/main/browser-tools.js';

let dir: string, token: string;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
async function reply(id: string, tool: string, file = 'demo.txt', extra = {}) {
  m.final = { messageId: `reply-${id}`, text: '```cos-tool\n' + JSON.stringify({ id, token, tool, path: file, ...extra }) + '\n```' };
  await acceptBrowserToolReply(m.session.id, m.session.conversationId);
}
function result() {
  const input = m.enqueue.mock.calls.at(-1)?.[0] as unknown as { text: string; browserTool: Parameters<typeof browserToolResultCurrent>[1] };
  expect(input).toBeTruthy();
  return { input, data: JSON.parse(input.text.split('\n')[1]!) };
}
beforeEach(async () => {
  dir = await makeTempDir('cos-browser-tools-');
  initConfigPath(dir); initDurableStore(dir);
  m.folder = { real: dir, virtual: '/work' }; m.blocked = false; m.final = null;
  m.session.projectId = '9a13679b-9c2a-4a65-a787-37c3a9ed7abc';
  m.session.conversationId = 'browser-chat';
  m.enqueue.mockClear(); m.note.mockClear();
  await saveConfig({ ...defaultConfig(), roots: [{ name: 'work', path: dir }], mcp: { instructions: '', toolTransport: 'extension' } });
  setBrowserToolsConnected(true);
  const instructions = await browserToolInstructions(m.session.id);
  token = /Token for this project chat: ([a-f0-9-]+)/.exec(instructions)![1]!;
  await fs.writeFile(path.join(dir, 'demo.txt'), 'original');
});
afterEach(async () => { setBrowserToolsConnected(false); resetDurableForTests(); await removeTempDir(dir); });

it('reads real files and sends a stable outbox result without executing a replay', async () => {
  expect(token).toMatch(/^[0-9]{8}$/);
  await reply('read1', 'read_file');
  expect(result().data.result).toEqual({ text: 'original', sha256: sha('original') });
  const first = result().input;
  await fs.writeFile(path.join(dir, 'demo.txt'), 'changed');
  await acceptBrowserToolReply(m.session.id, m.session.conversationId);
  expect(result().input).toEqual(first);
});

it('reissues a legacy grant without accepting the old code or a mistyped new code', async () => {
  const legacy = '11111111-2222-4333-8444-555555555555';
  const state = await readDurable<Record<string, { token: string }>>('browser-tool-requests');
  state![m.session.id]!.token = legacy;
  await writeDurableNow('browser-tool-requests', state);
  const instructions = await browserToolInstructions(m.session.id);
  token = /Token for this project chat: (\d{8})/.exec(instructions)![1]!;
  await reply('old-code', 'read_file', 'demo.txt', { token: legacy });
  await reply('wrong-code', 'read_file', 'demo.txt', { token: token.replace(/.$/, n => n === '9' ? '8' : '9') });
  expect(m.enqueue).not.toHaveBeenCalled();
  await reply('current-code', 'read_file');
  expect(result().data.result.text).toBe('original');
});
it('lists a real directory, creates and edits a file with revision checking', async () => {
  await reply('list', 'list_directory', '.');
  expect(result().data.result.entries).toContainEqual({ name: 'demo.txt', type: 'file' });
  await reply('create', 'write_file', 'new.txt', { content: 'first', expectedSha256: null });
  expect(await fs.readFile(path.join(dir, 'new.txt'), 'utf8')).toBe('first');
  await reply('edit', 'write_file', 'new.txt', { content: 'second', expectedSha256: sha('first') });
  expect(await fs.readFile(path.join(dir, 'new.txt'), 'utf8')).toBe('second');
  await reply('stale', 'write_file', 'new.txt', { content: 'wrong', expectedSha256: sha('first') });
  expect(result().data.result.error).toContain('refused');
  expect(await fs.readFile(path.join(dir, 'new.txt'), 'utf8')).toBe('second');
});
it('refuses traversal, unsupported tools, binary files and prose containing examples', async () => {
  await reply('escape', 'read_file', '../outside.txt'); expect(result().data.result.error).toContain('refused');
  await fs.writeFile(path.join(dir, 'binary'), Buffer.from([0, 1, 2]));
  await reply('binary', 'read_file', 'binary'); expect(result().data.result.error).toContain('refused');
  m.enqueue.mockClear(); await reply('shell', 'exec_command'); expect(m.enqueue).not.toHaveBeenCalled();
  expect(parseBrowserToolRequest('Example:\n' + m.final!.text)).toBeNull();
});
it('honors read-only and create/edit permissions without modifying files', async () => {
  await saveConfig({ ...getConfig(), readOnly: true });
  await reply('readonly', 'write_file', 'demo.txt', { content: 'no', expectedSha256: sha('original') });
  expect(await fs.readFile(path.join(dir, 'demo.txt'), 'utf8')).toBe('original');
  await saveConfig({ ...getConfig(), readOnly: false, capabilities: { ...getConfig().capabilities, create: false } });
  await reply('nocreate', 'write_file', 'no.txt', { content: 'no', expectedSha256: null });
  await expect(fs.stat(path.join(dir, 'no.txt'))).rejects.toThrow();
});
it('does not send results after navigation, revocation or a newer user turn', async () => {
  await reply('read', 'read_file'); const receipt = result().input.browserTool;
  expect(await browserToolResultCurrent(m.session.id, receipt)).toBe(true);
  m.final = null; expect(await browserToolResultCurrent(m.session.id, receipt)).toBe(false);
  m.session.conversationId = 'other-chat'; expect(await browserToolResultCurrent(m.session.id, receipt)).toBe(false);
  m.session.conversationId = 'browser-chat'; m.blocked = true;
  m.enqueue.mockClear(); await reply('blocked', 'write_file', 'no.txt', { content: 'no', expectedSha256: null });
  expect(m.enqueue).not.toHaveBeenCalled(); await expect(fs.stat(path.join(dir, 'no.txt'))).rejects.toThrow();
});
it('never replays a write claimed before a process interruption', async () => {
  await reply('create', 'write_file', 'new.txt', { content: 'created', expectedSha256: null });
  const state = await readDurable<Record<string, { calls: Array<{ result?: string }> }>>('browser-tool-requests');
  delete state![m.session.id]!.calls[0]!.result;
  await writeDurableNow('browser-tool-requests', state);
  await fs.writeFile(path.join(dir, 'new.txt'), 'externally changed');
  await acceptBrowserToolReply(m.session.id, m.session.conversationId);
  expect(result().data.error).toContain('Interrupted');
  expect(await fs.readFile(path.join(dir, 'new.txt'), 'utf8')).toBe('externally changed');
});

it('blocks symlink escapes, large files and writes over existing files with create', async () => {
  const outside = await makeTempDir('cos-browser-outside-');
  try {
    await fs.writeFile(path.join(outside, 'private.txt'), 'must stay outside');
    await fs.symlink(outside, path.join(dir, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await reply('link-read', 'read_file', 'link/private.txt'); expect(result().data.result.error).toContain('refused');
    await reply('link-write', 'write_file', 'link/private.txt', { content: 'no', expectedSha256: sha('must stay outside') });
    expect(await fs.readFile(path.join(outside, 'private.txt'), 'utf8')).toBe('must stay outside');
    await fs.writeFile(path.join(dir, 'large.txt'), 'x'.repeat(32769));
    await reply('large-read', 'read_file', 'large.txt'); expect(result().data.result.error).toContain('refused');
    await reply('existing', 'write_file', 'demo.txt', { content: 'no', expectedSha256: null });
    expect(await fs.readFile(path.join(dir, 'demo.txt'), 'utf8')).toBe('original');
  } finally { await removeTempDir(outside); }
});

it('keeps secrets masked and refuses editing the masked file', async () => {
  const content = 'OPENAI_API_KEY=sk-' + 'A'.repeat(48);
  await fs.writeFile(path.join(dir, 'secret.txt'), content);
  await reply('secret-read', 'read_file', 'secret.txt');
  expect(result().data.result.text).not.toContain('A'.repeat(48));
  expect(result().data.result.secretsMasked).toBe(true);
  await reply('secret-edit', 'write_file', 'secret.txt', { content: 'changed', expectedSha256: sha(content) });
  expect(await fs.readFile(path.join(dir, 'secret.txt'), 'utf8')).toBe(content);
  await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, secretsShield: false } });
  await reply('unmasked-read', 'read_file', 'secret.txt');
  const receipt = result().input.browserTool;
  expect(await browserToolResultCurrent(m.session.id, receipt)).toBe(true);
  await saveConfig({ ...getConfig(), ui: { ...getConfig().ui, secretsShield: true } });
  expect(await browserToolResultCurrent(m.session.id, receipt)).toBe(false);
});
