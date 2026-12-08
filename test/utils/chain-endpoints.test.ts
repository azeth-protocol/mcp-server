import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { TEST_PRIVATE_KEY } from '../helpers.js';

const { mockCreate } = vi.hoisted(() => ({ mockCreate: vi.fn() }));
vi.mock('@azeth/sdk', () => ({ AzethKit: { create: mockCreate } }));

import { createClient, resolveChainEndpoints } from '../../src/utils/client.js';

// The founder's configuration that triggered the bug: a Base Sepolia bundler in the generic variables.
const GENERIC_BUNDLER = 'https://api.pimlico.io/v2/84532/rpc?apikey=generic-key';
const GENERIC_PAYMASTER = 'https://paymaster.example/base-sepolia?apikey=generic-key';

describe('resolveChainEndpoints (one bundler URL serves one chain)', () => {
  const env = { AZETH_BUNDLER_URL: GENERIC_BUNDLER, AZETH_PAYMASTER_URL: GENERIC_PAYMASTER };

  it('applies the generic variables to the default chain (baseSepolia when AZETH_CHAIN is unset)', () => {
    expect(resolveChainEndpoints('baseSepolia', env)).toEqual({ bundlerUrl: GENERIC_BUNDLER, paymasterUrl: GENERIC_PAYMASTER });
  });

  it('passes nothing for any other chain, so the SDK uses the chain table', () => {
    expect(resolveChainEndpoints('arcTestnet', env)).toEqual({});
    expect(resolveChainEndpoints('ethereumSepolia', env)).toEqual({});
    expect(resolveChainEndpoints('base', env)).toEqual({});
    expect(resolveChainEndpoints('ethereum', env)).toEqual({});
  });

  it('follows AZETH_CHAIN, aliases included', () => {
    const arcDefault = { ...env, AZETH_CHAIN: 'arc' };
    expect(resolveChainEndpoints('arcTestnet', arcDefault)).toEqual({ bundlerUrl: GENERIC_BUNDLER, paymasterUrl: GENERIC_PAYMASTER });
    expect(resolveChainEndpoints('baseSepolia', arcDefault)).toEqual({});
  });

  it('honours per-chain overrides with the RPC variable suffixes', () => {
    const withOverrides = {
      ...env,
      AZETH_BUNDLER_URL_ARC_TESTNET: 'https://arc-bundler.example/rpc',
      AZETH_PAYMASTER_URL_ETH_SEPOLIA: 'https://pm.example/eth-sepolia',
      AZETH_BUNDLER_URL_BASE_SEPOLIA: 'https://base-sepolia-bundler.example/rpc',
    };
    expect(resolveChainEndpoints('arcTestnet', withOverrides)).toEqual({ bundlerUrl: 'https://arc-bundler.example/rpc' });
    expect(resolveChainEndpoints('ethereumSepolia', withOverrides)).toEqual({ paymasterUrl: 'https://pm.example/eth-sepolia' });
    expect(resolveChainEndpoints('baseSepolia', withOverrides)).toEqual({
      bundlerUrl: 'https://base-sepolia-bundler.example/rpc', paymasterUrl: GENERIC_PAYMASTER,
    });
  });
});

describe('createClient passes the bundler of the chain the tool call names', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreate.mockResolvedValue({ getSmartAccounts: vi.fn().mockResolvedValue([]) });
    for (const key of Object.keys(process.env)) {
      if (key.startsWith('AZETH_BUNDLER_URL') || key.startsWith('AZETH_PAYMASTER_URL')) vi.stubEnv(key, '');
    }
    vi.stubEnv('AZETH_PRIVATE_KEY', TEST_PRIVATE_KEY);
    vi.stubEnv('AZETH_GUARDIAN_KEY', '');
    vi.stubEnv('AZETH_CHAIN', '');
    vi.stubEnv('AZETH_BUNDLER_URL', GENERIC_BUNDLER);
    vi.stubEnv('AZETH_PAYMASTER_URL', GENERIC_PAYMASTER);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const config = () => mockCreate.mock.calls[0]![0] as { chain: string; bundlerUrl?: string; paymasterUrl?: string };

  it('default chain: the generic URLs are passed', async () => {
    await createClient();
    expect(config()).toMatchObject({ chain: 'baseSepolia', bundlerUrl: GENERIC_BUNDLER, paymasterUrl: GENERIC_PAYMASTER });
  });

  it('arcTestnet: the generic Base Sepolia URLs are NOT passed', async () => {
    await createClient('arcTestnet');
    expect(config().chain).toBe('arcTestnet');
    expect(config().bundlerUrl).toBeUndefined();
    expect(config().paymasterUrl).toBeUndefined();
  });

  it('ethereumSepolia (alias "sepolia"): the generic Base Sepolia URLs are NOT passed', async () => {
    await createClient('sepolia');
    expect(config().chain).toBe('ethereumSepolia');
    expect(config().bundlerUrl).toBeUndefined();
    expect(config().paymasterUrl).toBeUndefined();
  });

  it('a per-chain override is passed for its chain', async () => {
    vi.stubEnv('AZETH_BUNDLER_URL_ETH_SEPOLIA', 'https://eth-sepolia-bundler.example/rpc');
    await createClient('ethereumSepolia');
    expect(config().bundlerUrl).toBe('https://eth-sepolia-bundler.example/rpc');
    expect(config().paymasterUrl).toBeUndefined();
  });
});
