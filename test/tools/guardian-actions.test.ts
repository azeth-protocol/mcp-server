import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMockMcpServer } from '../helpers.js';

vi.mock('@azeth/sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@azeth/sdk')>();
  return {
    ...actual,
    vetoGuardrailChange: vi.fn(),
    guardianEvacuate: vi.fn(),
    getPendingGuardrailChanges: vi.fn(),
  };
});

import { vetoGuardrailChange, guardianEvacuate, getPendingGuardrailChanges } from '@azeth/sdk';
import { registerGuardianActionTools, resolveEvacuationToken } from '../../src/tools/guardian-actions.js';

const GUARDIAN_KEY = '0x' + '5d'.repeat(32);
const OWNER_KEY = '0x' + '0a'.repeat(32);
const ACCOUNT = '0x8C5715dAA0e9F0917dbe6A563C426F6c7da51dD6';
const TX = '0x' + 'ab'.repeat(32);
const WAD = 10n ** 18n;

function parse(result: unknown) {
  const r = result as { content: Array<{ text: string }>; isError?: boolean };
  return { text: r.content[0].text, parsed: JSON.parse(r.content[0].text), isError: r.isError };
}

describe('guardian action tools (veto, evacuate, watch)', () => {
  const server = createMockMcpServer();
  const saved = { ...process.env };
  beforeEach(() => {
    vi.clearAllMocks();
    registerGuardianActionTools(server);
    process.env['AZETH_GUARDIAN_KEY'] = GUARDIAN_KEY;
    process.env['AZETH_PRIVATE_KEY'] = OWNER_KEY;
  });
  afterEach(() => { process.env = { ...saved }; });

  it('registers the three tools', () => {
    for (const t of ['azeth_guardian_veto', 'azeth_guardian_evacuate', 'azeth_guardian_watch']) expect(server.tools.has(t)).toBe(true);
  });

  it('veto: signed by AZETH_GUARDIAN_KEY; the key never appears in the output', async () => {
    vi.mocked(vetoGuardrailChange).mockResolvedValue({ txHash: TX as `0x${string}`, account: ACCOUNT as `0x${string}`, changeHash: ('0x' + '77'.repeat(32)) as `0x${string}` });
    const { text, parsed, isError } = parse(await server.tools.get('azeth_guardian_veto')!.handler({ account: ACCOUNT }));
    expect(isError).toBeUndefined();
    expect(parsed.data.vetoedChangeHash).toBe('0x' + '77'.repeat(32));
    expect(parsed.meta.txHash).toBe(TX);
    const ctx = vi.mocked(vetoGuardrailChange).mock.calls[0]![0] as { guardianWallet: { account: { address: string } } };
    expect(ctx.guardianWallet.account.address).toBe(parsed.data.guardian);
    expect(text).not.toContain(GUARDIAN_KEY.slice(2));
  });

  it('refuses without any key (nothing sent)', async () => {
    delete process.env['AZETH_GUARDIAN_KEY'];
    delete process.env['AZETH_PRIVATE_KEY'];
    const { parsed, isError } = parse(await server.tools.get('azeth_guardian_veto')!.handler({ account: ACCOUNT }));
    expect(isError).toBe(true);
    expect(parsed.error.code).toBe('UNAUTHORIZED');
    expect(vetoGuardrailChange).not.toHaveBeenCalled();
  });

  it('refuses when the guardian key is the owner key of the target account (decided on-chain by the SDK)', async () => {
    process.env['AZETH_GUARDIAN_KEY'] = OWNER_KEY;
    const { AzethError } = await import('@azeth/common');
    vi.mocked(guardianEvacuate).mockRejectedValue(new AzethError(`The guardian key is the owner key of ${ACCOUNT}. Nothing was sent.`, 'UNAUTHORIZED'));
    const { text, parsed } = parse(await server.tools.get('azeth_guardian_evacuate')!.handler({ account: ACCOUNT, token: 'USDC' }));
    expect(parsed.error.code).toBe('UNAUTHORIZED');
    expect(parsed.error.message).toContain('owner key');
    expect(text).not.toContain(OWNER_KEY.slice(2));
  });

  it('without AZETH_GUARDIAN_KEY the process\'s own key signs (a guardian that also runs its own identity)', async () => {
    delete process.env['AZETH_GUARDIAN_KEY'];
    vi.mocked(vetoGuardrailChange).mockResolvedValue({ txHash: TX as `0x${string}`, account: ACCOUNT as `0x${string}`, changeHash: ('0x' + '77'.repeat(32)) as `0x${string}` });
    const { text, parsed, isError } = parse(await server.tools.get('azeth_guardian_veto')!.handler({ account: ACCOUNT }));
    expect(isError).toBeUndefined();
    const { privateKeyToAccount } = await import('viem/accounts');
    expect(parsed.data.guardian).toBe(privateKeyToAccount(OWNER_KEY as `0x${string}`).address);
    expect(text).not.toContain(OWNER_KEY.slice(2));
  });

  it('a guardian key equal to the process key is no longer refused up front (it may guard other accounts)', async () => {
    process.env['AZETH_GUARDIAN_KEY'] = OWNER_KEY;
    vi.mocked(vetoGuardrailChange).mockResolvedValue({ txHash: TX as `0x${string}`, account: ACCOUNT as `0x${string}`, changeHash: ('0x' + '77'.repeat(32)) as `0x${string}` });
    const { isError } = parse(await server.tools.get('azeth_guardian_veto')!.handler({ account: ACCOUNT }));
    expect(isError).toBeUndefined();
    expect(vetoGuardrailChange).toHaveBeenCalledOnce();
  });

  it('evacuate: resolves the token and reports the amount moved to the fixed emergency address', async () => {
    vi.mocked(guardianEvacuate).mockResolvedValue({
      txHash: TX as `0x${string}`, account: ACCOUNT as `0x${string}`, token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
      to: '0x000000000000000000000000000000000000E3E3', amount: 12_500_000n,
    });
    const { parsed } = parse(await server.tools.get('azeth_guardian_evacuate')!.handler({ chain: 'baseSepolia', account: ACCOUNT, token: 'usdc' }));
    expect(vi.mocked(guardianEvacuate).mock.calls[0]![2]).toBe('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
    expect(parsed.data).toMatchObject({ amount: '12500000', amountFormatted: '12.5', to: '0x000000000000000000000000000000000000E3E3' });
  });

  it('resolveEvacuationToken maps ETH/native, USDC and addresses; rejects anything else', () => {
    expect(resolveEvacuationToken('ETH', 'baseSepolia')).toBe('0x0000000000000000000000000000000000000000');
    expect(resolveEvacuationToken('native', 'arcTestnet')).toBe('0x0000000000000000000000000000000000000000');
    expect(resolveEvacuationToken('USDC', 'baseSepolia')).toBe('0x036CbD53842c5426634e7929541eC2318f3dCF7e');
    expect(resolveEvacuationToken(ACCOUNT, 'baseSepolia')).toBe(ACCOUNT);
    expect(resolveEvacuationToken('DOGE', 'baseSepolia')).toBeNull();
  });

  it('watch: reports pending changes with loosened fields and lists clear accounts (no key needed)', async () => {
    delete process.env['AZETH_GUARDIAN_KEY'];
    const rails = { maxTxAmountUSD: 10n * WAD, dailySpendLimitUSD: 100n * WAD, guardianMaxTxAmountUSD: 50n * WAD, guardianDailySpendLimitUSD: 500n * WAD, guardian: '0x1111111111111111111111111111111111111111' as `0x${string}`, emergencyWithdrawTo: '0x2222222222222222222222222222222222222222' as `0x${string}` };
    vi.mocked(getPendingGuardrailChanges).mockResolvedValue([{
      account: ACCOUNT as `0x${string}`, changeHash: ('0x' + '77'.repeat(32)) as `0x${string}`, executeAfter: 1_900_000_000n,
      status: 'waiting', secondsUntilExecutable: 3600n, current: rails, proposed: { ...rails, dailySpendLimitUSD: 1000n * WAD }, loosens: ['dailySpendLimitUSD'],
    }]);
    const other = '0x0000000000000000000000000000000000000abc';
    const { parsed, isError } = parse(await server.tools.get('azeth_guardian_watch')!.handler({ accounts: [ACCOUNT, other] }));
    expect(isError).toBeUndefined();
    expect(parsed.data.pending[0]).toMatchObject({ account: ACCOUNT, status: 'waiting', timeLeft: '60 minutes', loosens: ['dailySpendLimitUSD'], proposed: { dailySpendLimitUSD: '$1000' } });
    expect(parsed.data.clear).toEqual([other]);
    expect(parsed.data.action).toContain('azeth_guardian_veto');
  });
});
