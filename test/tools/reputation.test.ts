// Replaced 2026-12-05: the old suite tested azeth_submit_opinion / azeth_get_weighted_reputation / azeth_get_net_paid /
// azeth_get_active_opinion, whose contract functions were removed with the old ReputationModule. The ratings
// contract has rate / withdraw / respond, and reputation is read through the open rule rep-v2.1 (server endpoints).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { AzethError } from '@azeth/common';
import { createMockMcpServer, MOCK_SMART_ACCOUNT } from '../helpers.js';
import { registerReputationTools, summarizeReport } from '../../src/tools/reputation.js';

vi.mock('../../src/utils/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/client.js')>();
  return { ...actual, createClient: vi.fn() };
});

import { createClient } from '../../src/utils/client.js';

const mockedCreateClient = vi.mocked(createClient);
const TX = '0x' + 'ab'.repeat(32);
const CUSTOMER = '0x00000000000000000000000000000000000000c1';

function parse(result: unknown) {
  const r = result as { content: Array<{ text: string }>; isError?: boolean };
  return { text: r.content[0].text, parsed: JSON.parse(r.content[0].text), isError: r.isError };
}

const report = (ownView: unknown) => ({
  ruleVersion: 'rep-v2.1', chainId: 84532, asOf: 1_800_000_000, agentId: '7', buyer: MOCK_SMART_ACCOUNT.toLowerCase(),
  ownView,
  complaints: {
    ruleId: 'complaint-window-refund-serial-v1', label: 'Complaints from paying customers',
    open: { count: 1, clusters: 1, weightUsd: 4 }, resolved: { count: 0, byRefund: 0, byWithdrawal: 0, byChangedRating: 0 },
    notCounted: { serialLimit: 0, unpaid: 0 }, avoidForNewAgents: false,
    items: [{ rater: CUSTOMER, value: -60, status: 'open', weightUsd: 4, paidUsd: 4, refundedUsd: 0, cluster: 'c', ratedAt: 1_799_000_000, endedAt: null, feedbackIndex: '3', feedbackURI: 'https://x/why', tag1: 'quality', tag2: null, responses: [] }],
  },
  publicFacts: { label: 'Unverified activity: may include the seller\'s own wallets. This is not a score.', registeredAt: 1, firstSeenAt: 1, ageDays: 10, volumeAllTimeUsd: 100, volumeWindowUsd: 50, payingCustomers: 3, customerClusters: 2, volumeClusterCappedUsd: 80, refundRate: 0 },
});

describe('rating and reputation tools', () => {
  const server = createMockMcpServer();
  beforeEach(() => { vi.clearAllMocks(); registerReputationTools(server); });

  it('registers exactly the four new tools', () => {
    for (const t of ['azeth_rate', 'azeth_withdraw_rating', 'azeth_respond_to_rating', 'azeth_get_reputation']) expect(server.tools.has(t)).toBe(true);
    for (const t of ['azeth_submit_opinion', 'azeth_get_weighted_reputation', 'azeth_get_net_paid', 'azeth_get_active_opinion']) expect(server.tools.has(t)).toBe(false);
  });

  it('descriptions promise no global score, call activity unverified, and never claim ratings cannot be faked', () => {
    const src = readFileSync(new URL('../../src/tools/reputation.ts', import.meta.url), 'utf8');
    expect(src).toMatch(/There is no global score/);
    expect(src).toMatch(/never one global score/);
    expect(src).toContain('UNVERIFIED activity');
    expect(src.toLowerCase()).not.toContain('cannot be faked');
  });

  it('azeth_rate sends rate() from the smart account and flags a complaint', async () => {
    const client = { resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT), rate: vi.fn().mockResolvedValue(TX), destroy: vi.fn() };
    mockedCreateClient.mockResolvedValue(client as never);
    const { parsed, isError } = parse(await server.tools.get('azeth_rate')!.handler({ agentId: '7', rating: -60, feedbackURI: 'https://x/why' }));
    expect(isError).toBeUndefined();
    expect(client.rate).toHaveBeenCalledWith(expect.objectContaining({ agentId: 7n, value: -60, feedbackURI: 'https://x/why' }), MOCK_SMART_ACCOUNT);
    expect(parsed.data).toMatchObject({ complaint: true, rater: MOCK_SMART_ACCOUNT });
    expect(parsed.meta.txHash).toBe(TX);
  });

  it('azeth_rate rejects ratings outside [-100, 100] in its input schema', () => {
    const schema = (server.tools.get('azeth_rate') as unknown as { schema: { safeParse: (v: unknown) => { success: boolean } } }).schema;
    expect(schema.safeParse({ agentId: '7', rating: 101 }).success).toBe(false);
    expect(schema.safeParse({ agentId: '7', rating: -100 }).success).toBe(true);
  });

  it('azeth_withdraw_rating and azeth_respond_to_rating call the SDK', async () => {
    const client = {
      resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT),
      withdrawRating: vi.fn().mockResolvedValue(TX), respondToRating: vi.fn().mockResolvedValue(TX), destroy: vi.fn(),
    };
    mockedCreateClient.mockResolvedValue(client as never);
    await server.tools.get('azeth_withdraw_rating')!.handler({ agentId: '7' });
    expect(client.withdrawRating).toHaveBeenCalledWith(7n, MOCK_SMART_ACCOUNT);
    await server.tools.get('azeth_respond_to_rating')!.handler({ agentId: '7', client: CUSTOMER, feedbackIndex: '3', responseURI: 'https://x/answer' });
    expect(client.respondToRating).toHaveBeenCalledWith(expect.objectContaining({ agentId: 7n, client: CUSTOMER, feedbackIndex: 3n, responseURI: 'https://x/answer' }), MOCK_SMART_ACCOUNT);
  });

  it('a contract refusal (no live rating) is reported', async () => {
    mockedCreateClient.mockResolvedValue({
      resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT),
      withdrawRating: vi.fn().mockRejectedValue(new AzethError('This account has no live rating of that agent.', 'INVALID_INPUT')), destroy: vi.fn(),
    } as never);
    const { parsed, isError } = parse(await server.tools.get('azeth_withdraw_rating')!.handler({ agentId: '7' }));
    expect(isError).toBe(true);
    expect(parsed.error.code).toBe('INVALID_INPUT');
  });

  it('azeth_get_reputation reads with the caller as reader and keeps own view, complaints and facts separate', async () => {
    const client = {
      resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT),
      getReputation: vi.fn().mockResolvedValue(report({ status: 'scored', readers: [], score: 42.5, hasPath: true, readerSpendUsd: 10, priorWeightUsd: 2.5, ratingWeightUsd: 3, raters: [{ rater: CUSTOMER, value: 80, kind: 'bridged', weightUsd: 3, capUsd: 3, via: [] }], bridges: [{ bridge: CUSTOMER, readerSpendUsd: 10, lambda: 1, carriedUsd: 3 }] })),
      destroy: vi.fn(),
    };
    mockedCreateClient.mockResolvedValue(client as never);
    const { parsed } = parse(await server.tools.get('azeth_get_reputation')!.handler({ agentId: '7' }));
    expect(client.getReputation).toHaveBeenCalledWith(7n, expect.objectContaining({ buyer: MOCK_SMART_ACCOUNT }));
    expect(parsed.data.ownView).toMatchObject({ status: 'scored', score: 42.5 });
    expect(parsed.data.complaints.items[0]).toMatchObject({ status: 'open', text: 'https://x/why', feedbackIndex: '3' });
    expect(parsed.data.publicFacts.label).toContain('not a score');
  });

  it('buyer "none" asks for the anonymous view (no score)', async () => {
    const client = { resolveSmartAccount: vi.fn(), getReputation: vi.fn().mockResolvedValue(report(null)), destroy: vi.fn() };
    mockedCreateClient.mockResolvedValue(client as never);
    const { parsed } = parse(await server.tools.get('azeth_get_reputation')!.handler({ agentId: '7', buyer: 'none' }));
    const opts = client.getReputation.mock.calls[0]![1] as Record<string, unknown>;
    expect('buyer' in opts && opts['buyer'] === undefined).toBe(true);
    expect(parsed.data.ownView).toMatchObject({ status: 'no-reader', score: null });
  });

  it('verify=true reports whether the local recomputation matches', async () => {
    const r = report({ status: 'cold-start', readers: [], score: null, hasPath: false, readerSpendUsd: 0, priorWeightUsd: 0, ratingWeightUsd: 0, raters: [], bridges: [] });
    mockedCreateClient.mockResolvedValue({
      resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT),
      verifyReputation: vi.fn().mockResolvedValue({ served: r, local: {}, matches: true, ruleVersion: 'rep-v2.1' }), destroy: vi.fn(),
    } as never);
    const { parsed } = parse(await server.tools.get('azeth_get_reputation')!.handler({ agentId: '7', verify: true }));
    expect(parsed.data.verification).toMatchObject({ matches: true, rule: 'rep-v2.1' });
    expect(parsed.data.ownView).toMatchObject({ status: 'cold-start', score: null });
  });

  it('summarizeReport never invents a score without an own view', () => {
    expect(summarizeReport(report(null) as never).ownView).toMatchObject({ score: null });
  });
});
