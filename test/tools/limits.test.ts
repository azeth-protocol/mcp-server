import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { AzethError } from '@azeth/common';
import { createMockMcpServer, TEST_ADDRESS, MOCK_SMART_ACCOUNT } from '../helpers.js';
import { registerLimitTools } from '../../src/tools/limits.js';
import { registerTransferTools } from '../../src/tools/transfer.js';
import { registerGuardianApprovalTools } from '../../src/tools/guardian-approval.js';
import { guardianRequiredError, handleError } from '../../src/utils/response.js';

vi.mock('../../src/utils/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/client.js')>();
  return { ...actual, createClient: vi.fn() };
});

import { createClient } from '../../src/utils/client.js';

const mockedCreateClient = vi.mocked(createClient);
const TX = ('0x' + 'ab'.repeat(32)) as `0x${string}`;
const WAD = 10n ** 18n;
const GUARDIAN = '0x23073eAcBC85D174ead13Bd08D0738C925ee6899' as `0x${string}`;
const EMERGENCY = '0x77DCE0584BcBf62b7c6F6e28F4e2d67Fe079d687' as `0x${string}`;
const RAILS = { maxTxAmountUSD: WAD, dailySpendLimitUSD: 3n * WAD, guardianMaxTxAmountUSD: 5n * WAD, guardianDailySpendLimitUSD: 15n * WAD, guardian: GUARDIAN, emergencyWithdrawTo: EMERGENCY };

function parse(result: unknown) {
  const r = result as { content: Array<{ text: string }>; isError?: boolean };
  return { parsed: JSON.parse(r.content[0].text), isError: r.isError };
}

function kit(over: Record<string, unknown>) {
  const k = {
    address: TEST_ADDRESS,
    addresses: { guardianModule: '0x2500eeDCb62768448B6A3a6421b83DD265B388B0' },
    resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT),
    destroy: vi.fn(),
    ...over,
  };
  mockedCreateClient.mockResolvedValue(k as never);
  return k;
}

describe('limit, emergency and slot tools', () => {
  const server = createMockMcpServer();
  beforeEach(() => { vi.clearAllMocks(); registerLimitTools(server); });

  it('registers seven tools', () => {
    for (const t of ['azeth_propose_limits', 'azeth_apply_limits', 'azeth_cancel_limits_change', 'azeth_start_emergency_withdrawal',
      'azeth_execute_emergency_withdrawal', 'azeth_cancel_emergency_withdrawal', 'azeth_release_payment_slots']) {
      expect(server.tools.has(t)).toBe(true);
    }
  });

  it('propose (loosening): pending, says from when, until when, and that the guardian can veto', async () => {
    const executeAfter = 1_800_086_400n;
    const k = kit({
      proposeLimits: vi.fn().mockResolvedValue({
        txHash: TX, account: MOCK_SMART_ACCOUNT, outcome: 'pending', previous: RAILS, proposed: { ...RAILS, maxTxAmountUSD: 2n * WAD },
        loosens: ['maxTxAmountUSD'], executeAfter, changeHash: '0x' + '77'.repeat(32), message: 'Pending: ... the guardian can veto it',
      }),
    });
    const { parsed, isError } = parse(await server.tools.get('azeth_propose_limits')!.handler({ maxTxAmountUSD: 2 }));
    expect(isError).toBeUndefined();
    expect(k.proposeLimits).toHaveBeenCalledWith({ maxTxAmountUSD: 2 }, MOCK_SMART_ACCOUNT);
    expect(parsed.data).toMatchObject({
      outcome: 'pending', guardianCanVeto: true, takesEffect: new Date(Number(executeAfter) * 1000).toISOString(),
      applyUntil: new Date(Number(executeAfter + 72n * 3600n) * 1000).toISOString(),
      previous: { maxTxAmountUSD: '$1' }, proposed: { maxTxAmountUSD: '$2' }, loosens: ['maxTxAmountUSD'],
    });
    expect(parsed.meta.txHash).toBe(TX);
  });

  it('propose (tightening): applied now; refuses an empty request and a bad address before any call', async () => {
    kit({ proposeLimits: vi.fn().mockResolvedValue({ txHash: TX, account: MOCK_SMART_ACCOUNT, outcome: 'applied', previous: RAILS, proposed: { ...RAILS, maxTxAmountUSD: WAD / 2n }, loosens: [], message: 'Applied now' }) });
    const { parsed } = parse(await server.tools.get('azeth_propose_limits')!.handler({ maxTxAmountUSD: '0.5' }));
    expect(parsed.data).toMatchObject({ outcome: 'applied', takesEffect: 'now', proposed: { maxTxAmountUSD: '$0.50' } });
    mockedCreateClient.mockClear();
    expect(parse(await server.tools.get('azeth_propose_limits')!.handler({})).parsed.error.code).toBe('INVALID_INPUT');
    expect(parse(await server.tools.get('azeth_propose_limits')!.handler({ guardian: '0x12' })).parsed.error.code).toBe('INVALID_INPUT');
    expect(mockedCreateClient).not.toHaveBeenCalled();
  });

  it('apply before the delay: the SDK refusal (with the due time) reaches the caller', async () => {
    kit({ applyLimitsChange: vi.fn().mockRejectedValue(new AzethError('The pending limit change can be applied from 2027-01-01T00:00:00.000Z (in about 60 minutes). Nothing was sent.', 'GUARDIAN_REJECTED', { reason: 'TimelockNotExpired' })) });
    const { parsed, isError } = parse(await server.tools.get('azeth_apply_limits')!.handler({}));
    expect(isError).toBe(true);
    expect(parsed.error.message).toContain('can be applied from');
  });

  it('cancel limits change and emergency start/cancel pass through with tx hashes', async () => {
    kit({
      cancelLimitsChange: vi.fn().mockResolvedValue({ txHash: TX, account: MOCK_SMART_ACCOUNT, cancelledChangeHash: '0x' + '77'.repeat(32) }),
      startEmergencyWithdrawal: vi.fn().mockResolvedValue({ txHash: TX, account: MOCK_SMART_ACCOUNT, token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', destination: EMERGENCY, executeAfter: 1_800_003_600n, executableUntil: 1_800_090_000n, message: 'started' }),
      cancelEmergencyWithdrawal: vi.fn().mockResolvedValue({ txHash: TX, account: MOCK_SMART_ACCOUNT, token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }),
    });
    expect(parse(await server.tools.get('azeth_cancel_limits_change')!.handler({})).parsed.meta.txHash).toBe(TX);
    const started = parse(await server.tools.get('azeth_start_emergency_withdrawal')!.handler({ chain: 'baseSepolia', token: 'usdc' })).parsed;
    expect(started.data).toMatchObject({ destination: EMERGENCY, executableFrom: new Date(1_800_003_600_000).toISOString() });
    expect(parse(await server.tools.get('azeth_cancel_emergency_withdrawal')!.handler({})).parsed.data.message).toMatch(/nothing moved/);
  });

  it('release: a batch that has not expired is refused clearly (nothing sent)', async () => {
    kit({ releasePaymentBatches: vi.fn().mockRejectedValue(new AzethError('Batch #3 has not expired yet: it expires at 2027-01-01T00:00:00.000Z (in about 41 minutes). Unused slots can be released only after expiry. Nothing was sent.', 'INVALID_INPUT', { reason: 'PaymentSlotsNotExpired' })) });
    const { parsed, isError } = parse(await server.tools.get('azeth_release_payment_slots')!.handler({ batchId: '3' }));
    expect(isError).toBe(true);
    expect(parsed.error.message).toContain('has not expired yet');
  });

  it('release: reports released batches with the freed dollars', async () => {
    const k = kit({ releasePaymentBatches: vi.fn().mockResolvedValue({ account: MOCK_SMART_ACCOUNT, released: [{ batchId: 2n, txHashes: [TX], unusedSlots: 4n, freedUSD: 4n * WAD }], notExpired: [{ batchId: 3n, expiry: 1_800_000_000n, status: 'live' }] }) });
    const { parsed } = parse(await server.tools.get('azeth_release_payment_slots')!.handler({}));
    expect(k.releasePaymentBatches).toHaveBeenCalledWith({ account: MOCK_SMART_ACCOUNT });
    expect(parsed.data.released).toEqual([{ batchId: '2', txHashes: [TX], unusedSlots: '4', freedUSD: '$4' }]);
    expect(parsed.data.notExpired[0]).toMatchObject({ batchId: '3', status: 'live' });
  });
});

describe('interactive guardian approval (no shared key)', () => {
  const server = createMockMcpServer();
  const saved = { ...process.env };
  beforeEach(() => {
    vi.clearAllMocks();
    registerTransferTools(server);
    registerGuardianApprovalTools(server);
    delete process.env['AZETH_GUARDIAN_KEY'];
    delete process.env['AZETH_GUARDIAN_AUTO_SIGN'];
  });
  afterEach(() => { process.env = { ...saved }; });

  const refusal = new AzethError('Transfer of $0.70 exceeds per-transaction limit of $0.50. It fits the guardian tier', 'GUARDIAN_REJECTED', {
    reason: 'EXCEEDS_TX_LIMIT', fitsGuardianTier: true, guardianCosignPossible: true,
  });
  const waiting = {
    status: 'waiting', requestId: '11111111-2222-3333-4444-555555555555', account: MOCK_SMART_ACCOUNT, guardian: GUARDIAN,
    userOpHash: '0x' + '99'.repeat(32), expiresAt: '2027-01-01T00:20:00.000Z', operation: { type: 'transfer', description: 'Transfer of $0.70' },
  };

  it('transfer above the cap inside the guardian tier → request sent, "waiting_for_guardian" with a request id', async () => {
    const k = kit({
      transfer: vi.fn().mockRejectedValue(refusal),
      requestTransferCosignature: vi.fn().mockResolvedValue(waiting),
      publicClient: { readContract: vi.fn().mockResolvedValue(10_000_000n) },
    });
    const { parsed, isError } = parse(await server.tools.get('azeth_transfer')!.handler({
      chain: 'baseSepolia', to: TEST_ADDRESS, amount: '0.7', token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', decimals: 6,
    }));
    expect(isError).toBeUndefined();
    expect(k.requestTransferCosignature).toHaveBeenCalledWith({ to: TEST_ADDRESS, amount: 700_000n, token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e' }, undefined);
    expect(parsed.data).toMatchObject({ status: 'waiting_for_guardian', requestId: waiting.requestId, guardian: GUARDIAN });
    expect(parsed.data.next.join(' ')).toContain('azeth_guardian_status');
  });

  it('with auto-sign configured, no request is sent (the process co-signs itself)', async () => {
    process.env['AZETH_GUARDIAN_KEY'] = '0x' + '5d'.repeat(32);
    process.env['AZETH_GUARDIAN_AUTO_SIGN'] = 'true';
    const k = kit({ transfer: vi.fn().mockRejectedValue(refusal), requestTransferCosignature: vi.fn(), publicClient: { readContract: vi.fn().mockResolvedValue(10_000_000n) } });
    const { isError } = parse(await server.tools.get('azeth_transfer')!.handler({ chain: 'baseSepolia', to: TEST_ADDRESS, amount: '0.7', token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', decimals: 6 }));
    expect(isError).toBe(true);
    expect(k.requestTransferCosignature).not.toHaveBeenCalled();
  });

  it('status: completes an approved request and returns the transaction', async () => {
    const k = kit({ completeGuardianCosignature: vi.fn().mockResolvedValue({ status: 'submitted', requestId: waiting.requestId, account: MOCK_SMART_ACCOUNT, txHash: TX, operation: waiting.operation }) });
    const { parsed } = parse(await server.tools.get('azeth_guardian_status')!.handler({ request_id: waiting.requestId }));
    expect(k.completeGuardianCosignature).toHaveBeenCalledWith(waiting.requestId);
    expect(parsed.data.status).toBe('submitted');
    expect(parsed.meta.txHash).toBe(TX);
  });

  it('status: pending while the guardian has not answered (nothing sent)', async () => {
    kit({ completeGuardianCosignature: vi.fn().mockResolvedValue({ status: 'waiting', requestId: waiting.requestId, account: MOCK_SMART_ACCOUNT, guardian: GUARDIAN, expiresAt: waiting.expiresAt, operation: waiting.operation }) });
    const { parsed } = parse(await server.tools.get('azeth_guardian_status')!.handler({ request_id: waiting.requestId }));
    expect(parsed.data).toMatchObject({ status: 'pending', guardian: GUARDIAN });
  });

  it('approve: lists requests with the action decoded from the operation and the verification result', async () => {
    kit({
      listGuardianRequests: vi.fn().mockResolvedValue([{
        request: { requestId: waiting.requestId, reason: 'EXCEEDS_TX_LIMIT', operation: { description: 'Transfer of $0.70' }, limits: {}, expiresAt: waiting.expiresAt },
        from: TEST_ADDRESS,
        review: {
          requestId: waiting.requestId, account: MOCK_SMART_ACCOUNT, chainId: 84532, userOpHash: waiting.userOpHash, verified: true, problems: [],
          validUntil: 4_000_000_000n, usdValue: (7n * WAD) / 10n,
          action: { kind: 'token_transfer', target: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', recipient: TEST_ADDRESS, amount: 700_000n, amountFormatted: '0.7 USDC' },
        },
      }]),
    });
    const { parsed } = parse(await server.tools.get('azeth_guardian_approve')!.handler({}));
    expect(parsed.data.pendingCount).toBe(1);
    expect(parsed.data.requests[0]).toMatchObject({ verified: true, action: { kind: 'token_transfer', recipient: TEST_ADDRESS, amountFormatted: '0.7 USDC', usdValue: '$0.70' } });
  });

  it('approve: an unverified request is refused (nothing signed)', async () => {
    kit({ approveGuardianRequest: vi.fn().mockRejectedValue(new AzethError('Refusing to sign: This key is not the guardian.', 'UNAUTHORIZED')) });
    const { parsed, isError } = parse(await server.tools.get('azeth_guardian_approve')!.handler({ request_id: waiting.requestId, decision: 'approve' }));
    expect(isError).toBe(true);
    expect(parsed.error.code).toBe('UNAUTHORIZED');
  });
});

describe('GUARDIAN_COSIGN_REQUIRED guidance', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });

  it('recommends the interactive approval first and warns about a guardian key beside the owner key', () => {
    delete process.env['AZETH_GUARDIAN_KEY'];
    const r = guardianRequiredError('Transfer amount exceeds your standard spending limit.', { operation: 'transfer' }) as { content: Array<{ text: string }> };
    const suggestion = JSON.parse(r.content[0]!.text).error.suggestion as string;
    expect(suggestion.indexOf('Option 1 (recommended): ask the guardian')).toBeGreaterThanOrEqual(0);
    expect(suggestion.indexOf('AZETH_GUARDIAN_AUTO_SIGN')).toBeGreaterThan(suggestion.indexOf('Option 3'));
    expect(suggestion).toMatch(/tests only/);
    expect(suggestion).toMatch(/unprotected/);
  });

  it('the per-payment refusal names the guardian tier when the amount fits it', () => {
    const r = handleError(new AzethError('Transfer of $0.70 exceeds per-transaction limit of $0.50.', 'GUARDIAN_REJECTED', {
      reason: 'EXCEEDS_TX_LIMIT', maxTxAmountUSD: '$0.50', fitsGuardianTier: true, guardianMaxTxAmountUSD: '$5', guardianDailySpendLimitUSD: '$15',
    })) as { content: Array<{ text: string }> };
    const suggestion = JSON.parse(r.content[0]!.text).error.suggestion as string;
    expect(suggestion).toContain('fits the guardian tier (up to $5 per payment');
    expect(suggestion).toContain('azeth_guardian_approve');
  });

  it('timing refusals of the new tools get specific suggestions', () => {
    const s = (code: string, reason: string) => JSON.parse((handleError(new AzethError('x', code as 'GUARDIAN_REJECTED', { reason })) as { content: Array<{ text: string }> }).content[0]!.text).error.suggestion as string;
    expect(s('GUARDIAN_REJECTED', 'TimelockNotExpired')).toMatch(/Not due yet/);
    expect(s('GUARDIAN_REJECTED', 'ChangeAlreadyPending')).toMatch(/Cancel it first/);
    expect(s('INVALID_INPUT', 'PaymentSlotsNotExpired')).toMatch(/after the expiry/);
  });
});
