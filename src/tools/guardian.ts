import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { AZETH_CONTRACTS, FEE_BUDGET_ZERO_NOTICE, TOKENS, UNPROTECTED_WARNING, classifyProtection, getNativeSymbol } from '@azeth/common';
import { formatEther, formatUnits, parseUnits } from 'viem';
import { AzethAccountAbi, GuardianModuleAbi } from '@azeth/common/abis';
import { createClient, resolveChain, validateAddress } from '../utils/client.js';
import { resolveSmartAccount } from '../utils/resolve.js';
import { autoSignConfigured, requestWhitelistApproval, waitingForGuardian } from '../utils/guardian-request.js';
import { success, error, handleError, guardianRequiredError, formatUSD, needsGuardianCosign } from '../utils/response.js';

/** Register guardian MCP tools: azeth_get_guardrails, azeth_whitelist_protocol, azeth_usdc_gas */
export function registerGuardianTools(server: McpServer): void {
  // ──────────────────────────────────────────────
  // azeth_get_guardrails
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_get_guardrails',
    {
      description: [
        'View the guardian security configuration for a smart account.',
        '',
        'Use this when: You want to check spending limits, token/protocol whitelists,',
        'spending in the last 24 hours, the gas-fee budget, emergency withdrawal status, pending guardrail changes (with',
        'the proposed values and the actions available), or the recent payment-slot batches (status "releasable" =',
        'expired with unused slots to release with azeth_release_payment_slots).',
        '',
        'Returns: Full guardian state including spending limits (USD), whitelisted tokens',
        'and protocols, spending in the rolling 24-hour window ("daily" limit = any 24 hours),',
        'the native gas-fee budget for any 24 hours, and any pending timelock changes.',
        'Limits are enforced when an operation EXECUTES: an operation over a limit is included on-chain, fails,',
        'and pays its fee from the fee budget. The SDK simulates every operation first and does not send one that would fail.',
        'Gas fees have their own budget: a budget per 24 hours, set at one tenth of the daily limit when the limits are set.',
        'When the fee budget reads 0, "feeBudget.warning" says so: no operation that pays its own fee will validate; it can be set',
        'once the native price is fresh with GuardianModule.refreshFeeBudget(account), a direct call anyone can make (SDK: kit.refreshFeeBudget).',
        'Also the on-chain owner and "protection" { level, reasons } ("unprotected" = a single key, the owner or a guardian that is also the emergency address, can move all funds).',
        '',
        'This is read-only and safe to call at any time.',
        '',
        'Example: { "smartAccount": "me" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
        smartAccount: z.string().optional().describe('Smart account to inspect. Accepts address, "me", "#N", or account name. Defaults to first account.'),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain);

        // Resolve smart account (defaults to first)
        let account: `0x${string}`;
        if (args.smartAccount) {
          try {
            account = (await resolveSmartAccount(args.smartAccount, client))!;
          } catch (resolveErr) {
            return handleError(resolveErr);
          }
        } else {
          account = await client.resolveSmartAccount();
        }

        const chain = resolveChain(args.chain);
        const guardianAddr = AZETH_CONTRACTS[chain].guardianModule;

        // Parallel reads for efficiency: guardrails, spend in the rolling 24 h window, pending changes, fee budget
        const [guardrails, dailySpentUSD, pendingChange, pendingEmergency, owner, feeBudget] = await Promise.all([
          client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'getGuardrails',
            args: [account],
          }),
          client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'getDailySpentUSD',
            args: [account],
          }),
          client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'getPendingChange',
            args: [account],
          }),
          client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'getPendingEmergency',
            args: [account],
          }),
          // Owner from the account itself (not local state), for the protection classification
          client.publicClient.readContract({ address: account, abi: AzethAccountAbi, functionName: 'getOwner' }) as Promise<unknown>,
          // Native gas-fee budget (validation refuses an op whose worst-case fee exceeds what remains)
          (async () => {
            try { return await client.getFeeBudget(account); } catch { return null; }
          })(),
        ]);
        // Recent payment-slot batches (cheap: one read per batch) and the proposed values of a pending change
        const [batchList, pendingDecoded] = await Promise.all([
          (async () => { try { return await client.listPaymentBatches({ account, limit: 10 }); } catch { return null; } })(),
          (async () => {
            if (!(pendingChange as { exists: boolean }).exists) return null;
            try { return await client.getPendingLimitsChange(account); } catch { return null; }
          })(),
        ]);

        // Check common token whitelists (ETH, USDC, WETH)
        const ETH = '0x0000000000000000000000000000000000000000' as `0x${string}`;
        const usdc = TOKENS[chain].USDC;
        const weth = TOKENS[chain].WETH;

        // Azeth core executor modules — installed on every Azeth account by the
        // factory. These are NOT external protocols subject to the protocol
        // whitelist (isProtocolWhitelisted always returns false for them), so they
        // are reported separately as installedModules rather than as a misleading
        // protocolWhitelist:false (OBS-3).
        const paymentAgreementModule = AZETH_CONTRACTS[chain].paymentAgreementModule;
        const reputationModule = AZETH_CONTRACTS[chain].reputationModule;

        const [
          ethWhitelisted,
          usdcWhitelisted,
          wethWhitelisted,
        ] = await Promise.all([
          client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'isTokenWhitelisted',
            args: [account, ETH],
          }),
          client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'isTokenWhitelisted',
            args: [account, usdc],
          }),
          client.publicClient.readContract({
            address: guardianAddr,
            abi: GuardianModuleAbi,
            functionName: 'isTokenWhitelisted',
            args: [account, weth],
          }),
        ]);

        // Format the Guardrails struct (6 fields from ABI)
        const g = guardrails as {
          maxTxAmountUSD: bigint;
          dailySpendLimitUSD: bigint;
          guardianMaxTxAmountUSD: bigint;
          guardianDailySpendLimitUSD: bigint;
          guardian: `0x${string}`;
          emergencyWithdrawTo: `0x${string}`;
        };

        const dailySpent = dailySpentUSD as bigint;
        const dailyLimit = g.dailySpendLimitUSD;
        const dailyRemaining = dailyLimit > dailySpent ? dailyLimit - dailySpent : 0n;
        const dailyPercentUsed = dailyLimit > 0n
          ? Number((dailySpent * 10000n) / dailyLimit) / 100
          : 0;

        // Format pending change
        const pc = pendingChange as { changeHash: `0x${string}`; executeAfter: bigint; exists: boolean };
        const pe = pendingEmergency as { token: `0x${string}`; executeAfter: bigint; exists: boolean };

        const now = BigInt(Math.floor(Date.now() / 1000));
        const ownerAddr = typeof owner === 'string' && validateAddress(owner) ? owner as `0x${string}` : undefined;
        const protection = ownerAddr
          ? classifyProtection({ owner: ownerAddr, account, guardian: g.guardian, emergencyWithdrawTo: g.emergencyWithdrawTo })
          : null;

        return success({
          account,
          spendingLimits: {
            // M1: 2-decimal adaptive USD (formatUSD) instead of raw 18-decimal formatUnits,
            // matching every other USD field in the API.
            maxTransactionUSD: formatUSD(g.maxTxAmountUSD),
            dailySpendLimitUSD: formatUSD(dailyLimit),
            // "daily" = the rolling window: spending of the last 24 hours (a spend counts until 24 h after it,
            // up to one hour longer at hourly bucket edges; reserved payment slots count until their expiry + 24 h)
            dailySpentUSD: formatUSD(dailySpent),
            dailyRemainingUSD: formatUSD(dailyRemaining),
            dailyPercentUsed: `${dailyPercentUsed.toFixed(1)}%`,
            window: 'rolling: spending in the last 24 hours',
          },
          feeBudget: feeBudget ? {
            // Gas fees have their own budget: a budget per 24 hours, set at one tenth of the daily limit when the limits are set (fixed in the native currency:
            // ETH; USDC on Arc). Paymaster-sponsored operations do not use it.
            budget: `${formatEther(feeBudget.budgetWei)} ${getNativeSymbol(chain)}`,
            usedLast24h: `${formatEther(feeBudget.usedWei)} ${getNativeSymbol(chain)}`,
            remaining: `${formatEther(feeBudget.remainingWei)} ${getNativeSymbol(chain)}`,
            ...(feeBudget.budgetWei === 0n ? { warning: FEE_BUDGET_ZERO_NOTICE } : {}),
          } : null,
          guardianLimits: {
            guardianMaxTransactionUSD: formatUSD(g.guardianMaxTxAmountUSD),
            guardianDailySpendLimitUSD: formatUSD(g.guardianDailySpendLimitUSD),
          },
          owner: ownerAddr ?? null,
          guardian: g.guardian,
          emergencyWithdrawTo: g.emergencyWithdrawTo,
          protection,
          ...(protection?.level === 'unprotected' ? { warning: UNPROTECTED_WARNING } : {}),
          tokenWhitelist: {
            // Key is the native gas token: "ETH", or e.g. "USDC (native)" on Arc testnet.
            [getNativeSymbol(chain) === 'ETH' ? 'ETH' : `${getNativeSymbol(chain)} (native)`]: ethWhitelisted as boolean,
            USDC: usdcWhitelisted as boolean,
            WETH: wethWhitelisted as boolean,
          },
          // Core executor modules installed on the account (not external protocols).
          // These operate without being in the protocol whitelist.
          installedModules: {
            PaymentAgreementModule: paymentAgreementModule,
            ReputationModule: reputationModule,
          },
          pendingGuardrailChange: pc.exists ? {
            changeHash: pc.changeHash,
            executeAfter: new Date(Number(pc.executeAfter) * 1000).toISOString(),
            readyIn: pc.executeAfter > now
              ? `${Math.ceil(Number(pc.executeAfter - now) / 60)} minutes`
              : 'READY to execute',
            ...(pendingDecoded?.proposed ? {
              proposed: {
                maxTxAmountUSD: formatUSD(pendingDecoded.proposed.maxTxAmountUSD),
                dailySpendLimitUSD: formatUSD(pendingDecoded.proposed.dailySpendLimitUSD),
                guardianMaxTxAmountUSD: formatUSD(pendingDecoded.proposed.guardianMaxTxAmountUSD),
                guardianDailySpendLimitUSD: formatUSD(pendingDecoded.proposed.guardianDailySpendLimitUSD),
                guardian: pendingDecoded.proposed.guardian,
                emergencyWithdrawTo: pendingDecoded.proposed.emergencyWithdrawTo,
              },
              loosens: pendingDecoded.loosens,
            } : {}),
            status: pendingDecoded?.status ?? (pc.executeAfter > now ? 'waiting' : 'executable'),
            actions: 'Owner: azeth_apply_limits once due, or azeth_cancel_limits_change. Guardian: azeth_guardian_veto.',
          } : null,
          paymentSlotBatches: batchList ? {
            lastBatchId: batchList.lastBatchId.toString(),
            recent: batchList.batches.map((b) => ({
              batchId: b.batchId.toString(),
              status: b.status,
              slots: b.count,
              checked: b.released,
              expiresAt: new Date(Number(b.expiry) * 1000).toISOString(),
              ...(b.payee ? { payee: b.payee } : {}),
            })),
            ...(batchList.batches.some((b) => b.status === 'releasable')
              ? { releasable: 'Expired batches with unchecked slots: release them with azeth_release_payment_slots to take their unused amount off the 24-hour window.' }
              : {}),
          } : null,
          pendingEmergencyWithdrawal: pe.exists ? {
            token: pe.token,
            executeAfter: new Date(Number(pe.executeAfter) * 1000).toISOString(),
            readyIn: pe.executeAfter > now
              ? `${Math.ceil(Number(pe.executeAfter - now) / 60)} minutes`
              : 'READY to execute',
          } : null,
        });
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );

  // ──────────────────────────────────────────────
  // azeth_whitelist_protocol
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_whitelist_protocol',
    {
      description: [
        'Add or remove a protocol (contract address) from your smart account\'s guardian whitelist.',
        '',
        'Use this when: You need to interact with a new DeFi protocol or contract through',
        'executor modules (like PaymentAgreementModule). Protocols must be whitelisted for',
        'automated operations to succeed.',
        '',
        'The "protocol" field must be a valid Ethereum address of the contract to whitelist.',
        '',
        'Returns: Confirmation of the whitelist update with transaction hash.',
        '',
        'Note: This requires a UserOperation (gas). Only the account owner can modify whitelists.',
        'Whitelisting a protocol allows executor modules to interact with it on your behalf.',
        'Whitelist additions require guardian co-signature. Without a guardian key configured here the tool asks the',
        'guardian to approve this exact addition over XMTP ("waiting_for_guardian" with a request_id; the guardian approves',
        'with azeth_guardian_approve; you complete with azeth_guardian_status).',
        'WARNING: a self-guardian account (guardian == owner) is UNPROTECTED: the owner key signs as',
        'its own guardian, so this check (and every spending limit) protects nothing. Check',
        '"protection" via azeth_get_guardrails and set a separate guardian.',
        '',
        'Example: { "protocol": "0x71D52798e3D0f5766f6f0AFEd6710EB5D1FF4DF9", "allowed": true }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
        protocol: z.string().describe('Protocol/contract address to whitelist or delist (0x...).'),
        allowed: z.boolean().describe('true to whitelist, false to remove from whitelist.'),
        smartAccount: z.string().optional().describe('Smart account address, name, or "#N". Defaults to first smart account.'),
      }),
    },
    async (args) => {
      if (!validateAddress(args.protocol)) {
        return error('INVALID_INPUT', `Invalid protocol address: "${args.protocol}".`, 'Must be 0x-prefixed followed by 40 hex characters.');
      }

      let client;
      let whitelistAccount: `0x${string}` | undefined;
      try {
        client = await createClient(args.chain);

        let account: `0x${string}`;
        if (args.smartAccount) {
          try {
            account = (await resolveSmartAccount(args.smartAccount, client))!;
          } catch (resolveErr) {
            return handleError(resolveErr);
          }
        } else {
          account = await client.resolveSmartAccount();
        }
        whitelistAccount = account;

        const txHash = await client.setProtocolWhitelist(
          args.protocol as `0x${string}`,
          args.allowed,
          account,
        );

        const action = args.allowed ? 'whitelisted' : 'removed from whitelist';
        // Resolve protocol name for known Azeth contracts
        const chain = resolveChain(args.chain);
        const contracts = AZETH_CONTRACTS[chain];
        const protocolLower = args.protocol.toLowerCase();
        let protocolName = args.protocol.slice(0, 6) + '...' + args.protocol.slice(-4);
        if (protocolLower === contracts.paymentAgreementModule.toLowerCase()) protocolName = 'PaymentAgreementModule';
        else if (protocolLower === contracts.reputationModule.toLowerCase()) protocolName = 'ReputationModule';
        else if (protocolLower === contracts.trustRegistryModule.toLowerCase()) protocolName = 'TrustRegistryModule';
        else if (protocolLower === contracts.guardianModule.toLowerCase()) protocolName = 'GuardianModule';
        else if (protocolLower === contracts.factory.toLowerCase()) protocolName = 'AzethFactory';

        return success(
          {
            protocol: args.protocol,
            protocolName,
            allowed: args.allowed,
            message: `${protocolName} (${args.protocol}) ${action} on account ${account}.`,
          },
          { txHash },
        );
      } catch (err) {
        // Whitelist additions need the guardian co-signature: refused before sending (pre-flight decodes
        // UserOpNeedsGuardian).
        if (needsGuardianCosign(err)) {
          // No guardian key co-signs here: ask the guardian to approve this exact addition (no key is shared)
          if (client && whitelistAccount && args.allowed && !autoSignConfigured()) {
            try {
              return waitingForGuardian(await requestWhitelistApproval(client, 'protocol', args.protocol as `0x${string}`, whitelistAccount));
            } catch (reqErr) {
              return guardianRequiredError(
                `Protocol whitelisting requires guardian co-signature; the approval request could not be sent: ${reqErr instanceof Error ? reqErr.message : String(reqErr)}`,
                { operation: 'whitelist_protocol' },
              );
            }
          }
          return guardianRequiredError(
            'Protocol whitelisting requires guardian co-signature (guardrail-loosening change).',
            { operation: 'whitelist_protocol' },
          );
        }
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );

  // ──────────────────────────────────────────────
  // azeth_usdc_gas
  // ──────────────────────────────────────────────
  server.registerTool(
    'azeth_usdc_gas',
    {
      description: [
        'Pay gas fees in USDC through Circle Paymaster: read, or set, how much USDC the paymaster may take from your smart account.',
        '',
        'Use this when: you want operations to pay their gas fee in USDC instead of the native currency',
        '(azeth_transfer with "gasInUSDC": true, or AZETH_GAS_IN_USDC=true for every operation).',
        '',
        'Circle Paymaster is an on-chain paymaster for EntryPoint v0.7 on Base and Base Sepolia. It takes the fee in USDC',
        'from the account by transferFrom, so the account must approve it once, on-chain (an Azeth account signs no permits).',
        'Two steps: (1) allow the paymaster as a spender with azeth_whitelist_protocol (needs the guardian);',
        '(2) call this tool with "approve": the amount is the most the paymaster can take in total until you approve again.',
        'The approval counts in full against the per-payment cap and the 24-hour limit when it is granted.',
        '',
        'Returns: the paymaster address and its current USDC allowance; with "approve", also the transaction hash.',
        '',
        'Example: { } (read) or { "approve": "0.40" }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Circle Paymaster exists on "base" and "baseSepolia".'),
        approve: z.string().regex(/^\d+(\.\d{1,6})?$/).optional().describe('USDC amount to approve for gas fees (e.g., "0.40"). Replaces the current allowance. Omit to read only.'),
        smartAccount: z.string().optional().describe('Smart account address, name, or "#N". Defaults to first smart account.'),
      }),
    },
    async (args) => {
      let client;
      try {
        client = await createClient(args.chain, { gasInUsdc: false });
        const account = args.smartAccount
          ? (await resolveSmartAccount(args.smartAccount, client))!
          : await client.resolveSmartAccount();
        const txHash = args.approve !== undefined
          ? await client.approveUsdcGas(parseUnits(args.approve, 6), account)
          : undefined;
        const { paymaster, allowance } = await client.getUsdcGasAllowance(account);
        return success(
          {
            account,
            paymaster,
            allowanceUSDC: formatUnits(allowance, 6),
            ...(txHash ? { txHash } : {}),
            note: 'Use azeth_transfer with "gasInUSDC": true to pay a transfer\'s gas fee in USDC from this allowance.',
          },
          txHash ? { txHash } : undefined,
        );
      } catch (err) {
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );
}
