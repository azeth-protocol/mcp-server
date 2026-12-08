import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockMcpServer, MOCK_SMART_ACCOUNT as OWNER } from '../helpers.js';
import { registerAccountTools } from '../../src/tools/account.js';
import { registerGuardianTools } from '../../src/tools/guardian.js';

vi.mock('../../src/utils/client.js', async (orig) => ({ ...(await orig<typeof import('../../src/utils/client.js')>()), createClient: vi.fn() }));
import { createClient } from '../../src/utils/client.js';

const [DEPLOYED, GUARDIAN, RECOVERY] = ['0x' + '99'.repeat(20), '0x' + '11'.repeat(20), '0x' + '22'.repeat(20)];
const createArgs = { chain: 'baseSepolia', name: 'A', entityType: 'agent', description: 'd', capabilities: ['x'] };
const server = createMockMcpServer();
const mockClient = (c: Record<string, unknown>) => vi.mocked(createClient).mockResolvedValue({ destroy: vi.fn(), ...c } as never);
const call = async (tool: string, args: Record<string, unknown>) =>
  JSON.parse((await server.tools.get(tool)!.handler(args) as { content: Array<{ text: string }> }).content[0]!.text).data;

describe('F-2: MCP unprotected-account labelling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const k of ['AZETH_GUARDIAN_KEY', 'AZETH_EMERGENCY_ADDRESS']) delete process.env[k];
    registerAccountTools(server);
    registerGuardianTools(server);
    mockClient({ address: OWNER, createAccount: vi.fn().mockResolvedValue({ account: DEPLOYED, tokenId: 7n, txHash: '0xabc' }) });
  });

  it('azeth_create_account labels all-defaults unprotected and names both defaults', async () => {
    const d = await call('azeth_create_account', createArgs);
    // three reasons: guardian = owner, emergency = owner, guardian = emergency address (A3 label rule)
    expect(d).toMatchObject({ protection: { level: 'unprotected', reasons: [expect.any(String), expect.any(String), expect.stringContaining('the guardian key alone can take all funds')] }, emergencyWithdrawToSource: 'default: owner EOA' });
    expect(d.warning).toMatch(/^UNPROTECTED: .*Guardian defaulted to the owner EOA.*Emergency address defaulted to the owner EOA/);
  });

  it('azeth_create_account is not silent when only the emergency address falls back', async () => {
    const d = await call('azeth_create_account', { ...createArgs, guardian: GUARDIAN });
    expect(d.protection.level).toBe('unprotected');
    expect(d.warning).toMatch(/^UNPROTECTED: (?!.*Guardian defaulted).*Emergency address defaulted to the owner EOA/);
  });

  it('azeth_create_account: separate guardian + emergency address is protected, no warning', async () => {
    process.env['AZETH_EMERGENCY_ADDRESS'] = RECOVERY;
    const d = await call('azeth_create_account', { ...createArgs, guardian: GUARDIAN });
    delete process.env['AZETH_EMERGENCY_ADDRESS'];
    expect(d).toMatchObject({ protection: { level: 'protected', reasons: [] }, emergencyWithdrawToSource: 'AZETH_EMERGENCY_ADDRESS env var' });
    expect(d.warning).toBeUndefined();
  });

  it('azeth_create_account: a supplied-but-invalid env guardian key or emergency address fails instead of falling back', async () => {
    const raw = async (args: Record<string, unknown>) => JSON.parse((await server.tools.get('azeth_create_account')!.handler(args) as { content: Array<{ text: string }> }).content[0]!.text);
    for (const [k, v] of [['AZETH_GUARDIAN_KEY', '0xnot-a-key'], ['AZETH_EMERGENCY_ADDRESS', '0x1234']] as const) {
      process.env[k] = v;
      const r = await raw(createArgs);
      delete process.env[k];
      expect(r).toMatchObject({ success: false, error: { code: 'INVALID_INPUT', message: expect.stringContaining(k) } });
    }
    expect(vi.mocked(createClient).mock.results.length).toBe(2);
  });

  it('azeth_create_account: every testnet gets the testnet default caps', async () => {
    const createAccount = vi.fn().mockResolvedValue({ account: DEPLOYED, tokenId: 7n, txHash: '0xabc' });
    mockClient({ address: OWNER, createAccount });
    await call('azeth_create_account', { ...createArgs, chain: 'ethereumSepolia' });
    expect(createAccount.mock.calls[0]![0].guardrails).toMatchObject({ maxTxAmountUSD: 100n * 10n ** 18n, dailySpendLimitUSD: 1000n * 10n ** 18n });
  });

  it('azeth_get_guardrails classifies from the on-chain owner, not local state', async () => {
    const reads: Record<string, unknown> = {
      getOwner: OWNER,
      getGuardrails: { maxTxAmountUSD: 1n, dailySpendLimitUSD: 1n, guardianMaxTxAmountUSD: 5n, guardianDailySpendLimitUSD: 5n, guardian: GUARDIAN, emergencyWithdrawTo: OWNER.toLowerCase() },
      getPendingChange: { exists: false }, getPendingEmergency: { exists: false },
    };
    const readContract = vi.fn().mockImplementation(async ({ functionName }: { functionName: string }) => reads[functionName] ?? 0n);
    mockClient({ address: RECOVERY, resolveSmartAccount: vi.fn().mockResolvedValue(DEPLOYED), publicClient: { readContract } });
    const d = await call('azeth_get_guardrails', { chain: 'baseSepolia' });
    expect(readContract).toHaveBeenCalledWith(expect.objectContaining({ address: DEPLOYED, functionName: 'getOwner' }));
    expect(d.owner).toBe(OWNER);
    expect(d.protection).toEqual({ level: 'unprotected', reasons: [expect.stringContaining('emergency address is the owner key')] });
    expect(d.warning).toMatch(/^UNPROTECTED: /);
  });

  it('azeth_accounts includes the on-chain classification per account', async () => {
    const getAccountProtection = vi.fn().mockImplementation(async (a: string) => a === DEPLOYED
      ? { guardian: OWNER, emergencyWithdrawTo: OWNER, level: 'unprotected', reasons: ['r1'] }
      : { guardian: GUARDIAN, emergencyWithdrawTo: RECOVERY, level: 'protected', reasons: [] });
    mockClient({ address: OWNER, getSmartAccounts: vi.fn().mockResolvedValue([DEPLOYED, GUARDIAN]), getAccountProtection, publicClient: { readContract: vi.fn().mockResolvedValue(0n) } });
    const d = await call('azeth_accounts', { chain: 'baseSepolia' });
    expect(d.accounts[0]).toMatchObject({ guardian: OWNER, protection: { level: 'unprotected', reasons: ['r1'] } });
    expect(d.accounts[1].protection).toEqual({ level: 'protected', reasons: [] });
    expect(d.warning).toMatch(/^UNPROTECTED: /);
  });

  it('azeth_whitelist_protocol calls a self-guardian account unprotected, not a convenience', () => {
    const descs = new Map<string, string>();
    registerGuardianTools({ registerTool: (n: string, c: { description: string }) => descs.set(n, c.description) } as never);
    const desc = descs.get('azeth_whitelist_protocol')!;
    expect(desc).toMatch(/self-guardian account \(guardian == owner\) is UNPROTECTED/);
    expect(desc).not.toMatch(/co-sign automatically/);
  });

  it('parameter descriptions say omitting guardian or emergency address makes the account UNPROTECTED', () => {
    const shape = (server.tools.get('azeth_create_account')!.schema as { shape: Record<string, { description: string }> }).shape;
    expect([shape['guardian']!.description, shape['emergencyWithdrawTo']!.description]).toEqual([expect.stringContaining('UNPROTECTED'), expect.stringContaining('UNPROTECTED')]);
  });
});
