import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createMockMcpServer, MOCK_SMART_ACCOUNT as FIRST } from '../helpers.js';
import { registerAccountTools } from '../../src/tools/account.js';
import { registerPaymentTools } from '../../src/tools/payments.js';

vi.mock('../../src/utils/client.js', async (orig) => ({ ...(await orig<typeof import('../../src/utils/client.js')>()), createClient: vi.fn() }));
// The SSRF guard resolves the host; answer with a public IP so no real DNS is used.
vi.mock('node:dns/promises', () => ({ default: { lookup: vi.fn().mockResolvedValue([{ address: '93.184.216.34', family: 4 }]) } }));
import { createClient } from '../../src/utils/client.js';

const OTHER = '0x' + '77'.repeat(20);
const HASH = `0x${'ab'.repeat(32)}`;
const server = createMockMcpServer();
registerAccountTools(server);
registerPaymentTools(server);
const call = async (tool: string, args: Record<string, unknown>) =>
  JSON.parse((await server.tools.get(tool)!.handler(args) as { content: Array<{ text: string }> }).content[0]!.text);
const body = () => new Response('{"ok":true}', { status: 200 });

describe('azeth_history reports the account it was asked for (B1)', () => {
  beforeEach(() => vi.clearAllMocks());

  it('queries and labels the explicit address, not the first account', async () => {
    const tx = { hash: HASH, from: OTHER, to: FIRST, value: 5n, token: null, blockNumber: 9n, timestamp: 0 };
    const getHistory = vi.fn().mockResolvedValue({ transactions: [tx], indexedHistoryUnavailable: false });
    vi.mocked(createClient).mockResolvedValue({ address: FIRST, smartAccount: FIRST, getHistory, destroy: vi.fn() } as never);
    const r = await call('azeth_history', { chain: 'baseSepolia', smartAccount: OTHER });
    expect(getHistory).toHaveBeenCalledWith({ limit: 10 }, OTHER);
    expect(r.data.smartAccount).toBe(OTHER);
  });
});

describe('azeth_pay / azeth_smart_pay surface the settlement tx hash (B2)', () => {
  beforeEach(() => vi.clearAllMocks());
  const service = { name: 'S', endpoint: 'https://api.example.com', tokenId: 1n, reputation: 50 };
  const run = async (tool: 'azeth_pay' | 'azeth_smart_pay', result: Record<string, unknown>) => {
    const r = { response: body(), service, attemptsCount: 1, ...result };
    vi.mocked(createClient).mockResolvedValue({ address: FIRST, fetch402: vi.fn().mockResolvedValue(r), smartFetch402: vi.fn().mockResolvedValue(r), destroy: vi.fn() } as never);
    return call(tool, tool === 'azeth_pay' ? { url: 'https://api.example.com/data' } : { capability: 'price-feed' });
  };

  it.each(['azeth_pay', 'azeth_smart_pay'] as const)('%s returns txHash (data + meta) and settlementVerified when known', async (tool) => {
    const r = await run(tool, { paymentMade: true, amount: 10000n, paymentMethod: 'smart-account', txHash: HASH, settlementVerified: true });
    expect(r.data).toMatchObject({ txHash: HASH, settlementVerified: true });
    expect(r.data.txHashNote).toBeUndefined();
    expect(r.meta.txHash).toBe(HASH);
  });

  it.each(['azeth_pay', 'azeth_smart_pay'] as const)('%s says so explicitly when no hash is available', async (tool) => {
    const paid = await run(tool, { paymentMade: true, amount: 10000n, paymentMethod: 'x402', settlementVerified: false });
    expect(paid.data).toMatchObject({ txHash: null, settlementVerified: false, txHashNote: expect.stringContaining('no settlement transaction hash') });
    const session = await run(tool, { paymentMade: false, paymentMethod: 'session', settlementVerified: false });
    expect(session.data).toMatchObject({ txHash: null, txHashNote: expect.stringContaining('nothing was paid now') });
  });

  it.each(['azeth_pay', 'azeth_smart_pay'] as const)('%s flags a payment the seller rejected after settlement (C2)', async (tool) => {
    const r = await run(tool, { paymentMade: true, amount: 10000n, paymentMethod: 'smart-account', txHash: HASH, settlementVerified: true, sellerRejectedPayment: true });
    expect(r.data).toMatchObject({ txHash: HASH, delivered: false, warning: expect.stringContaining('did not accept the payment proof') });
  });
});
