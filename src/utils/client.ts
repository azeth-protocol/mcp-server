import { homedir } from 'node:os';
import { join } from 'node:path';
import { AzethKit, type AzethKitConfig } from '@azeth/sdk';
import {
  AzethError,
  CIRCLE_PAYMASTER_V07,
  resolveBundlerUrlFromEnv,
  resolveChainAlias,
  resolvePaymasterUrlFromEnv,
  resolveViemChain,
  RPC_ENV_KEYS,
  type EnvRecord,
  type XMTPConfig,
  type SupportedChainName,
} from '@azeth/common';

/** Resolve a chain argument to a canonical SupportedChainName.
 *  Resolution order: explicit arg > AZETH_CHAIN env > 'baseSepolia' default.
 *  Accepts aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet".
 */
export function resolveChain(argChain?: string): SupportedChainName {
  const raw = argChain ?? process.env['AZETH_CHAIN'];
  if (!raw) return 'baseSepolia';

  const canonical = resolveChainAlias(raw);
  if (!canonical) {
    throw new AzethError(
      `Unknown chain "${raw}". Supported: "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc-testnet", "arc").`,
      'INVALID_INPUT',
    );
  }
  return canonical;
}

// Re-export for consumers within mcp-server that may still import from here
export { resolveViemChain };

/** Bundler and paymaster URLs the environment configures for ONE chain.
 *
 *  A bundler URL belongs to one chain. `AZETH_BUNDLER_URL` / `AZETH_PAYMASTER_URL` therefore apply only to
 *  the default chain (`resolveChain(undefined)`: AZETH_CHAIN, or baseSepolia). Another chain is served by its
 *  per-chain variable (`AZETH_BUNDLER_URL_<SUFFIX>` / `AZETH_PAYMASTER_URL_<SUFFIX>`, same suffixes as
 *  `AZETH_RPC_URL_<SUFFIX>`), or by nothing: the SDK then takes the bundler from the chain table
 *  (`SUPPORTED_CHAINS[chain].bundlerBaseUrl` + PIMLICO_API_KEY).
 *
 *  @param chain - Chain the tool call is for
 *  @param env - Environment to read; defaults to `process.env`
 */
export function resolveChainEndpoints(
  chain: SupportedChainName,
  env: EnvRecord = process.env,
): { bundlerUrl?: string; paymasterUrl?: string } {
  // The helpers use the same default chain as resolveChain(undefined). An unknown AZETH_CHAIN names no
  // chain, so the generic variables then apply to none (resolveChain reports the bad value when a call
  // relies on it).
  const bundlerUrl = resolveBundlerUrlFromEnv(chain, env)?.url;
  const paymasterUrl = resolvePaymasterUrlFromEnv(chain, env)?.url;
  return {
    ...(bundlerUrl ? { bundlerUrl } : {}),
    ...(paymasterUrl ? { paymasterUrl } : {}),
  };
}

/** Create an AzethKit instance using the private key from the AZETH_PRIVATE_KEY
 *  environment variable. The private key is NEVER accepted as a tool parameter.
 *
 *  After creation, attempts to resolve existing smart account(s) from the factory.
 *  If no accounts exist yet, the smart account will be null (createAccount() sets it).
 *
 *  LOW-6 (internal review): A new AzethKit instance is created per MCP tool call. This is intentionally
 *  stateless — each call gets a fresh client with no shared mutable state, which prevents
 *  cross-request contamination and simplifies error recovery. For production optimization,
 *  a singleton pattern with health-check reconnection could reduce RPC setup overhead per call.
 *
 *  N5: per-call statelessness does NOT cause repeated azeth_pay to double-settle —
 *  prevention is SERVER-side, not client-side. Providers record the verified on-chain
 *  payer of every settlement (including pre-settled smart-account payments, via
 *  preSettledPaymentMiddleware → recordPayment) into their SIWx storage keyed by
 *  resource path, and the SDK attempts a fresh SIWx sign-in on every fetch402 call —
 *  so a repeat call re-presents the same smart-account identity and is granted access
 *  with no new settlement, no client state required. (A client-side grant cache was
 *  tried and removed as behaviorally inert: the server is authoritative and the SIWx
 *  attempt is already unconditional.) Against a provider deployed before
 *  payer-recording, the SIWx retry is denied and the client pays again — exact legacy
 *  behavior until that provider is redeployed.
 */
export async function createClient(
  chain?: SupportedChainName | string,
  options?: { gasInUsdc?: boolean },
): Promise<AzethKit> {
  const privateKey = process.env['AZETH_PRIVATE_KEY'];
  if (!privateKey) {
    throw new AzethError(
      'AZETH_PRIVATE_KEY environment variable is required. Set it before using Azeth tools.',
      'UNAUTHORIZED',
    );
  }
  if (!validatePrivateKey(privateKey)) {
    throw new AzethError(
      'AZETH_PRIVATE_KEY is malformed. Must be 0x-prefixed followed by 64 hex characters.',
      'UNAUTHORIZED',
    );
  }

  // Guardian co-signing key (optional — enables auto-approval for operations exceeding spending limits)
  const guardianKey = process.env['AZETH_GUARDIAN_KEY'];
  if (guardianKey && !validatePrivateKey(guardianKey)) {
    throw new AzethError(
      'AZETH_GUARDIAN_KEY is malformed. Must be 0x-prefixed followed by 64 hex characters.',
      'UNAUTHORIZED',
    );
  }

  const resolvedChain = resolveChain(chain);

  // Guardian auto-sign: must be explicitly set to "true" to enable.
  // When false (default), operations exceeding limits require interactive guardian approval.
  const guardianAutoSign = process.env['AZETH_GUARDIAN_AUTO_SIGN']?.toLowerCase() === 'true';

  const config: AzethKitConfig = {
    privateKey: privateKey as `0x${string}`,
    chain: resolvedChain,
    serverUrl: process.env['AZETH_SERVER_URL'],
    guardianKey: guardianKey as `0x${string}` | undefined,
    guardianAutoSign,
    // Reserved x402 payment slots: allocation must persist across tool calls (one client per call) so a
    // retry re-sends the same signed payment and a slot index is never handed out twice.
    slotStoreDir: slotStoreDir(),
    // Guardian co-signature requests must survive across tool calls: the owner completes a request in a later call.
    guardianRequestDir: guardianRequestDir(),
    // Gas fee in USDC through Circle Paymaster: asked for by the tool call (fails on a chain without that
    // paymaster), or by AZETH_GAS_IN_USDC=true for every operation on the chains that have it.
    gasInUsdc: options?.gasInUsdc
      ?? (process.env['AZETH_GAS_IN_USDC']?.toLowerCase() === 'true' && CIRCLE_PAYMASTER_V07[resolvedChain] !== undefined),
  };

  // SDK resolves RPC from SUPPORTED_CHAINS[chain].rpcDefault when config.rpcUrl is not set.
  // Per-chain env vars (AZETH_RPC_URL_BASE_SEPOLIA, etc.) override the default.
  const rpcUrl = process.env[RPC_ENV_KEYS[resolvedChain]];
  if (rpcUrl) {
    config.rpcUrl = rpcUrl;
  }

  // Bundler/paymaster: per-chain variables, or the generic ones for the default chain only. For any other
  // chain nothing is passed and the SDK takes the bundler from the chain table (a generic URL sent to
  // another chain's operations fails with "AA20 account not deployed").
  const endpoints = resolveChainEndpoints(resolvedChain);
  if (endpoints.bundlerUrl) {
    config.bundlerUrl = endpoints.bundlerUrl;
  }
  if (endpoints.paymasterUrl) {
    config.paymasterUrl = endpoints.paymasterUrl;
  }

  // Wire XMTP config from env vars for persistent installations.
  // Without a persistent encryption key, each MCP call creates a new XMTP installation
  // which quickly exhausts the 10-installation-per-inbox limit.
  const xmtpEncryptionKey = process.env['XMTP_ENCRYPTION_KEY'];
  if (xmtpEncryptionKey) {
    const xmtpConfig: XMTPConfig = {
      dbEncryptionKey: xmtpEncryptionKey,
      env: (process.env['XMTP_ENV'] as 'production' | 'dev') ?? 'production',
    };
    const xmtpDbPath = process.env['XMTP_DB_PATH'];
    if (xmtpDbPath) {
      xmtpConfig.dbPath = xmtpDbPath;
    }
    config.xmtp = xmtpConfig;
  }

  const client = await AzethKit.create(config);

  // Auto-resolve smart account(s) if any exist on-chain.
  // Non-fatal: if no account exists yet, callers will get null from .smartAccount
  try {
    await client.getSmartAccounts();
  } catch {
    // No smart accounts deployed yet — fine, createAccount() will set them
  }

  return client;
}

/** Directory for persisted payment-slot allocation: AZETH_SLOT_DIR, else ~/.azeth/slots. Nothing is
 *  written there until the first slot payment. */
export function slotStoreDir(): string {
  return process.env['AZETH_SLOT_DIR'] ?? join(homedir(), '.azeth', 'slots');
}

/** Directory for the owner's pending guardian co-signature requests: AZETH_GUARDIAN_REQUEST_DIR, else
 *  ~/.azeth/guardian-requests. Nothing is written there until the first request. */
export function guardianRequestDir(): string {
  return process.env['AZETH_GUARDIAN_REQUEST_DIR'] ?? join(homedir(), '.azeth', 'guardian-requests');
}

/** Validate that a string looks like a hex private key */
export function validatePrivateKey(key: string): key is `0x${string}` {
  return /^0x[0-9a-fA-F]{64}$/.test(key.trim());
}

/** Validate that a string looks like an Ethereum address */
export function validateAddress(addr: string): addr is `0x${string}` {
  return /^0x[0-9a-fA-F]{40}$/.test(addr.trim());
}
