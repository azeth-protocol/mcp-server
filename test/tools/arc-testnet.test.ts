import { describe, it, expect, vi, beforeEach } from 'vitest';
import { arcTestnetChain } from '@azeth/common';
import { getAllBalances } from '@azeth/sdk';
import { createMockMcpServer, MOCK_SMART_ACCOUNT } from '../helpers.js';
import { registerAccountTools } from '../../src/tools/account.js';

// Mock the client utility so we never hit real chains
vi.mock('../../src/utils/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/client.js')>();
  return { ...actual, createClient: vi.fn() };
});

import { createClient, resolveChain } from '../../src/utils/client.js';

const mockedCreateClient = vi.mocked(createClient);
const EOA = '0xE0A0000000000000000000000000000000000000' as `0x${string}`;
const FACTORY = '0x8e53Cd20652De970f399447fd36DF4fA39C8B7D2' as `0x${string}`;
const NATIVE = '0x0000000000000000000000000000000000000000';
const ARC_USDC = '0x3600000000000000000000000000000000000000';
const USD = 10n ** 18n;

function parse(result: unknown) {
  const r = result as { content: Array<{ text: string }>; isError?: boolean };
  return { parsed: JSON.parse(r.content[0]!.text), isError: r.isError };
}

describe('arcTestnet in the MCP server', () => {
  const server = createMockMcpServer();

  beforeEach(() => {
    vi.clearAllMocks();
    registerAccountTools(server);
  });

  it('resolves "arc", "arc-testnet" and "arcTestnet"', () => {
    expect(resolveChain('arc')).toBe('arcTestnet');
    expect(resolveChain('arc-testnet')).toBe('arcTestnet');
    expect(resolveChain('arcTestnet')).toBe('arcTestnet');
  });

  it('azeth_balance: native USDC and its ERC-20 view are one balance, counted once (oracle mocked)', async () => {
    // Oracle (getOwnerBalancesAndUSD) prices both views of the same 5 USDC at $5 each.
    const oracle = [
      [
        { account: EOA, balances: [{ token: NATIVE, balance: 0n, usdValue: 0n }], totalUSD: 0n },
        {
          account: MOCK_SMART_ACCOUNT,
          balances: [
            { token: NATIVE, balance: 5n * USD, usdValue: 5n * USD },
            { token: ARC_USDC, balance: 5_000_000n, usdValue: 5n * USD },
          ],
          totalUSD: 10n * USD,
        },
      ],
      10n * USD,
    ];
    const readContract = vi.fn().mockResolvedValueOnce(oracle).mockRejectedValue(new Error('no registry'));
    const publicClient = { readContract, chain: arcTestnetChain };
    mockedCreateClient.mockResolvedValue({
      address: EOA,
      publicClient,
      getAllBalances: () => getAllBalances(publicClient as never, 'arcTestnet', FACTORY, EOA),
      destroy: vi.fn(),
    } as never);

    const { parsed, isError } = parse(await server.tools.get('azeth_balance')!.handler({ chain: 'arcTestnet' }));
    expect(isError).toBeUndefined();
    expect(parsed.data.grandTotalUSD).toBe('$5');
    expect(parsed.data.accounts[1].totalUSD).toBe('$5');
    expect(parsed.data.note).toMatch(/ONE balance/);
    const tokens = parsed.data.accounts[1].balances.map((b: { token: string }) => b.token);
    expect(tokens[0]).toBe('USDC (native, 18 decimals)');
    expect(tokens[1]).toBe('USDC (ERC-20 view of the native balance, 6 decimals)');
    expect(JSON.stringify(parsed.data)).not.toContain('ETH');
  });

  it('azeth_create_account: testnet caps, native + USDC whitelist (no WETH), direct-path note', async () => {
    const createAccount = vi.fn().mockResolvedValue({
      account: MOCK_SMART_ACCOUNT, tokenId: 7n, txHash: '0xabc', creationPath: 'direct',
    });
    mockedCreateClient.mockResolvedValue({ address: EOA, createAccount, destroy: vi.fn() } as never);

    const { parsed } = parse(await server.tools.get('azeth_create_account')!.handler({
      chain: 'arc', name: 'ArcBot', entityType: 'agent', description: 'Arc demo', capabilities: ['demo'],
    }));
    const call = createAccount.mock.calls[0]![0] as { tokens: string[]; guardrails: { maxTxAmountUSD: bigint; dailySpendLimitUSD: bigint } };
    expect(call.tokens).toEqual([NATIVE, ARC_USDC]);
    expect(call.guardrails.maxTxAmountUSD).toBe(100n * USD);
    expect(call.guardrails.dailySpendLimitUSD).toBe(1000n * USD);
    expect(parsed.data.creationPathNote).toMatch(/No gasless relay on this chain.*USDC/);
  });
});
