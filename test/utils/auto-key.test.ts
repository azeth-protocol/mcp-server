import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// D1: ensurePrivateKey never overwrites ~/.azeth/key. A fresh temporary HOME per test (homedir() reads it).
describe('ensurePrivateKey (D1)', () => {
  let dir = '';
  let stderr: ReturnType<typeof vi.spyOn>;
  const keyFile = () => join(dir, 'key');
  const logs = () => stderr.mock.calls.map((c) => String(c[0])).join('');
  const ensure = async () => (await import('../../src/utils/auto-key.js')).ensurePrivateKey();
  beforeEach(() => {
    vi.resetModules();
    process.env['HOME'] = mkdtempSync(join(tmpdir(), 'azeth-mcp-key-'));
    dir = join(process.env['HOME'], '.azeth');
    delete process.env['AZETH_PRIVATE_KEY'];
    stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => { stderr.mockRestore(); delete process.env['AZETH_PRIVATE_KEY']; });

  it('leaves an invalid key file untouched, uses an in-memory key and never prints key material', async () => {
    const realButMalformed = 'ab'.repeat(32); // a real key missing its 0x prefix
    mkdirSync(dir, { mode: 0o700 });
    writeFileSync(keyFile(), realButMalformed, { mode: 0o600 });
    await ensure();
    expect(readFileSync(keyFile(), 'utf-8')).toBe(realButMalformed);
    expect(process.env['AZETH_PRIVATE_KEY']).toMatch(/^0x[0-9a-f]{64}$/);
    expect(logs()).toContain('left untouched');
    expect(logs()).not.toContain(realButMalformed);
    expect(logs()).not.toContain(process.env['AZETH_PRIVATE_KEY']!.slice(2));
  });

  it('leaves an unreadable key path untouched', async () => {
    mkdirSync(keyFile(), { recursive: true }); // a directory where the file should be: read fails
    await ensure();
    expect(statSync(keyFile()).isDirectory()).toBe(true);
    expect(logs()).toMatch(/Could not read ~\/\.azeth\/key \(EISDIR\)\. The file was left untouched/);
  });

  it('creates a missing key file owner-only and reloads the same key next time', async () => {
    await ensure();
    const first = readFileSync(keyFile(), 'utf-8');
    expect(statSync(keyFile()).mode & 0o777).toBe(0o600);
    delete process.env['AZETH_PRIVATE_KEY'];
    vi.resetModules();
    await ensure();
    expect(process.env['AZETH_PRIVATE_KEY']).toBe(first);
    expect(readFileSync(keyFile(), 'utf-8')).toBe(first);
  });
});
