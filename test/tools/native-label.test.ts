import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseEther } from 'viem';
import { createMockMcpServer, TEST_ADDRESS, TEST_USDC_ADDRESS, MOCK_SMART_ACCOUNT } from '../helpers.js';
import { registerAccountTools } from '../../src/tools/account.js';
import { registerTransferTools } from '../../src/tools/transfer.js';
import { nativeTokenLabel } from '../../src/utils/response.js';

vi.mock('../../src/utils/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/utils/client.js')>();
  return { ...actual, createClient: vi.fn() };
});

import { createClient } from '../../src/utils/client.js';

const mockedCreateClient = vi.mocked(createClient);
const EOA = '0xE0A0000000000000000000000000000000000000';

function parse(result: unknown) {
  const r = result as { content: Array<{ text: string }>; isError?: boolean };
  return { parsed: JSON.parse(r.content[0]!.text), isError: r.isError };
}

describe('nativeTokenLabel', () => {
  it('prints the chain\'s native symbol for the SDK\'s native sentinel', () => {
    expect(nativeTokenLabel('ETH', 'arcTestnet')).toBe('USDC');
    expect(nativeTokenLabel('ETH', 'baseSepolia')).toBe('ETH');
    expect(nativeTokenLabel('ETH', 'ethereumSepolia')).toBe('ETH');
  });

  it('returns an ERC-20 address unchanged', () => {
    expect(nativeTokenLabel(TEST_USDC_ADDRESS, 'arcTestnet')).toBe(TEST_USDC_ADDRESS);
    expect(nativeTokenLabel(TEST_USDC_ADDRESS, 'baseSepolia')).toBe(TEST_USDC_ADDRESS);
  });
});

describe('native transfers on Arc testnet are labelled USDC, not ETH (bug 3)', () => {
  const server = createMockMcpServer();

  beforeEach(() => {
    vi.clearAllMocks();
    registerAccountTools(server);
    registerTransferTools(server);
  });

  function transferClient() {
    return {
      address: EOA,
      resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT),
      getBalance: vi.fn().mockResolvedValue({ eth: parseEther('1') }),
      // The SDK reports a native transfer with the sentinel 'ETH' on every chain.
      transfer: vi.fn().mockResolvedValue({
        txHash: '0xtransferhash', from: MOCK_SMART_ACCOUNT, to: TEST_ADDRESS, amount: parseEther('0.01'), token: 'ETH',
      }),
      publicClient: {
        getTransactionReceipt: vi.fn().mockResolvedValue({ gasUsed: 100_000n, effectiveGasPrice: 30_000_000_000n, logs: [] }),
      },
      destroy: vi.fn(),
    };
  }

  it('azeth_transfer on arcTestnet: token is "USDC" and nothing in the result says ETH', async () => {
    mockedCreateClient.mockResolvedValue(transferClient() as never);
    const { parsed, isError } = parse(await server.tools.get('azeth_transfer')!.handler({
      chain: 'arcTestnet', to: TEST_ADDRESS, amount: '0.01',
    }));
    expect(isError).toBeUndefined();
    expect(parsed.data.token).toBe('USDC');
    expect(parsed.data.gasCostUSDC).toBeDefined();
    expect(JSON.stringify(parsed.data)).not.toContain('ETH');
  });

  it('azeth_transfer on baseSepolia: a native transfer is still labelled "ETH"', async () => {
    mockedCreateClient.mockResolvedValue(transferClient() as never);
    const { parsed } = parse(await server.tools.get('azeth_transfer')!.handler({
      chain: 'baseSepolia', to: TEST_ADDRESS, amount: '0.01',
    }));
    expect(parsed.data.token).toBe('ETH');
  });

  it('azeth_transfer of an ERC-20: the token address is printed unchanged', async () => {
    const client = transferClient();
    client.transfer.mockResolvedValue({
      txHash: '0xtransferhash', from: MOCK_SMART_ACCOUNT, to: TEST_ADDRESS, amount: 10_000n, token: TEST_USDC_ADDRESS,
    });
    Object.assign(client.publicClient, { readContract: vi.fn().mockResolvedValue(1_000_000n) });
    mockedCreateClient.mockResolvedValue(client as never);
    const { parsed } = parse(await server.tools.get('azeth_transfer')!.handler({
      chain: 'arcTestnet', to: TEST_ADDRESS, amount: '0.01', token: TEST_USDC_ADDRESS, decimals: 6,
    }));
    expect(parsed.data.token).toBe(TEST_USDC_ADDRESS);
  });

  it('azeth_deposit on arcTestnet: token is "USDC" and nothing in the result says ETH', async () => {
    mockedCreateClient.mockResolvedValue({
      address: EOA,
      resolveSmartAccount: vi.fn().mockResolvedValue(MOCK_SMART_ACCOUNT),
      deposit: vi.fn().mockResolvedValue({
        txHash: '0xdeposithash', from: EOA, to: MOCK_SMART_ACCOUNT, amount: parseEther('0.01'), token: 'ETH',
      }),
      destroy: vi.fn(),
    } as never);
    const { parsed, isError } = parse(await server.tools.get('azeth_deposit')!.handler({ chain: 'arcTestnet', amount: '0.01' }));
    expect(isError).toBeUndefined();
    expect(parsed.data.token).toBe('USDC');
    expect(JSON.stringify(parsed.data)).not.toContain('ETH');
  });
});
