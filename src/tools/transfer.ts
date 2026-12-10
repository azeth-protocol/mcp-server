import { z } from 'zod';
import { parseEther, parseUnits, formatEther, erc20Abi } from 'viem';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getNativeSymbol } from '@azeth/common';
import { createClient, resolveChain, validateAddress } from '../utils/client.js';
import { resolveAddress, resolveSmartAccount } from '../utils/resolve.js';
import { success, error, handleError, guardianRequiredError, needsGuardianCosign, nativeTokenLabel } from '../utils/response.js';
import { autoSignConfigured, isGuardianSatisfiable, waitingForGuardian } from '../utils/guardian-request.js';

/** Register the azeth_transfer MCP tool */
export function registerTransferTools(server: McpServer): void {
  server.registerTool(
    'azeth_transfer',
    {
      description: [
        'Send ETH or ERC-20 tokens FROM your Azeth smart account to another address.',
        '',
        'Use this when: You need to pay another participant, fund an account, or move tokens between addresses.',
        '',
        'The "to" field accepts: an Ethereum address, a participant name (resolved via trust registry),',
        '"me" (your first smart account), or "#N" (Nth account index from azeth_accounts).',
        '',
        'IMPORTANT: This sends FROM your smart account, not your EOA. Ensure your smart account is funded.',
        'Use azeth_deposit first to fund your smart account if needed.',
        'One EOA can own multiple smart accounts — specify which one, or defaults to first.',
        '',
        'Returns: Transaction hash, sender smart account address, recipient address (with resolution info), and amount sent.',
        '',
        'Note: This is a state-changing operation. The tool shows the resolved address before executing.',
        'Limits: per transaction and in the last 24 hours. On-chain, a transfer over a limit is included, fails, and pays',
        'its fee from the fee budget. This tool simulates the transfer first and does not send one that would fail (no fee);',
        'if one is included and fails anyway, the result is OPERATION_REVERTED: its fee was paid, nothing else moved.',
        'Above the per-payment cap or the 24-hour limit but inside the guardian tier (or at a stale price), and with no guardian',
        'key configured here, the tool asks the account\'s guardian to approve this exact transfer over XMTP and returns',
        'status "waiting_for_guardian" with a request_id (nothing sent yet). The guardian approves with azeth_guardian_approve;',
        'you complete with azeth_guardian_status { request_id }.',
        'For ETH transfers, omit the token parameter. For ERC-20 tokens, provide the token contract address AND decimals.',
        'The amount is in human-readable units (e.g., "1.5" for 1.5 ETH or "100" for 100 USDC).',
        'The sender account is determined by the AZETH_PRIVATE_KEY environment variable.',
        '',
        'Example: { "to": "Alice", "amount": "0.001" } or { "to": "0x1234...abcd", "amount": "10", "token": "0x036C...CF7e", "decimals": 6 }',
      ].join('\n'),
      inputSchema: z.object({
        chain: z.string().optional().describe('Target chain. Defaults to AZETH_CHAIN env var or "baseSepolia". Accepts "base", "baseSepolia", "ethereumSepolia", "ethereum", "arcTestnet" (and aliases like "base-sepolia", "eth-sepolia", "sepolia", "eth", "mainnet", "arc").'),
        to: z.string().describe('Recipient: Ethereum address, participant name, "me", or "#N" (account index).'),
        amount: z.string().describe('Amount to send in human-readable units (e.g., "1.5" for 1.5 ETH, "100" for 100 USDC).'),
        token: z.string().optional().describe('ERC-20 token contract address. Omit to send the chain\'s native currency (ETH; USDC on Arc testnet).'),
        decimals: z.coerce.number().int().min(0).max(18).optional().describe('Token decimals for ERC-20 transfers. REQUIRED when token is specified. Use 6 for USDC, 18 for WETH.'),
        smartAccount: z.string().optional().describe('Smart account to transfer from: address, name, or "#N". If omitted, uses your first smart account.'),
        gasInUSDC: z.boolean().optional().describe('Pay the gas fee of this transfer in USDC through Circle Paymaster (Base and Base Sepolia). The account must have approved the paymaster first (azeth_usdc_gas).'),
      }),
    },
    async (args) => {
      if (args.token && !validateAddress(args.token)) {
        return error('INVALID_INPUT', `Invalid token address: "${args.token}".`, 'Must be 0x-prefixed followed by 40 hex characters.');
      }
      if (args.token && args.decimals === undefined) {
        return error('INVALID_INPUT', 'decimals is required when token address is provided.', 'Use 6 for USDC, 18 for WETH.');
      }

      let client;
      // Kept for the guardian-approval path in the catch block
      let toResolved: Awaited<ReturnType<typeof resolveAddress>> | undefined;
      let fromAccount: `0x${string}` | undefined;
      let amount: bigint | undefined;
      try {
        client = await createClient(args.chain, args.gasInUSDC === undefined ? undefined : { gasInUsdc: args.gasInUSDC });

        // Resolve "to": address, name, "me", "#N"
        try {
          toResolved = await resolveAddress(args.to, client, 'account');
        } catch (resolveErr) {
          return handleError(resolveErr);
        }

        // Resolve smartAccount: address, name, "#N"
        if (args.smartAccount) {
          try {
            fromAccount = await resolveSmartAccount(args.smartAccount, client);
          } catch (resolveErr) {
            return handleError(resolveErr);
          }
        }

        const tokenAddress = args.token as `0x${string}` | undefined;
        const decimals = args.decimals ?? 18;
        try {
          amount = tokenAddress
            ? parseUnits(args.amount, decimals)
            : parseEther(args.amount);
        } catch {
          return error('INVALID_INPUT', 'Invalid amount format — must be a valid decimal number');
        }

        // Pre-flight: check balance before submitting UserOp
        try {
          const senderAccount = fromAccount ?? await client.resolveSmartAccount();
          if (tokenAddress) {
            // Direct ERC-20 balanceOf call — getBalance() keys by symbol, not address
            const available = await client.publicClient.readContract({
              address: tokenAddress,
              abi: erc20Abi,
              functionName: 'balanceOf',
              args: [senderAccount],
            });
            if (available < amount) {
              const { formatUnits } = await import('viem');
              return error(
                'INSUFFICIENT_BALANCE',
                `Insufficient token balance: have ${formatUnits(available, decimals)}, need ${args.amount}.`,
                `Fund your smart account (${senderAccount}) before retrying.`,
              );
            }
          } else {
            const balance = await client.getBalance(senderAccount);
            if (balance.eth < amount) {
              const sym = getNativeSymbol(resolveChain(args.chain));
              return error(
                'INSUFFICIENT_BALANCE',
                `Insufficient ${sym} balance: have ${formatEther(balance.eth)} ${sym}, need ${args.amount} ${sym}.`,
                `Fund your smart account (${fromAccount ?? senderAccount}) before retrying.`,
              );
            }
          }
        } catch {
          // Balance check is best-effort; proceed and let the bundler return details on failure
        }

        const result = await client.transfer(
          { to: toResolved.address, amount, token: tokenAddress },
          fromAccount,
        );

        // Enrich response with transaction receipt data (gas, events)
        let receiptData: Record<string, unknown> = {};
        try {
          const receipt = await client.publicClient.getTransactionReceipt({ hash: result.txHash as `0x${string}` });
          const gasUsed = receipt.gasUsed;
          const effectiveGasPrice = receipt.effectiveGasPrice;
          const gasCostWei = gasUsed * effectiveGasPrice;
          const { formatTokenAmount } = await import('@azeth/common');

          // Decode known events from logs
          const events: Array<{ name: string; args: Record<string, string> }> = [];
          try {
            const { decodeEventLog } = await import('viem');
            const { GuardianModuleAbi, ReputationModuleAbi: RepAbi } = await import('@azeth/common/abis');
            const knownAbis = [GuardianModuleAbi, RepAbi];
            for (const log of receipt.logs) {
              for (const abi of knownAbis) {
                try {
                  const decoded = decodeEventLog({ abi, data: log.data, topics: log.topics });
                  const stringArgs: Record<string, string> = {};
                  for (const [k, v] of Object.entries(decoded.args as Record<string, unknown>)) {
                    stringArgs[k] = typeof v === 'bigint' ? v.toString() : String(v);
                  }
                  events.push({ name: decoded.eventName, args: stringArgs });
                  break; // matched this log
                } catch {
                  // This ABI doesn't match this log — try next
                }
              }
            }
          } catch {
            // Event decoding failure is non-fatal
          }

          receiptData = {
            gasUsed: gasUsed.toString(),
            [`gasCost${getNativeSymbol(resolveChain(args.chain))}`]: formatTokenAmount(gasCostWei, 18, 8),
            ...(events.length > 0 ? { events } : {}),
          };
        } catch {
          // Receipt fetch failure is non-fatal
        }

        return success(
          {
            txHash: result.txHash,
            from: result.from,
            to: result.to,
            amount: args.amount,
            token: nativeTokenLabel(result.token, resolveChain(args.chain)),
            ...(toResolved.resolvedFrom ? {
              resolvedTo: `"${toResolved.resolvedFrom}" → ${toResolved.address}`,
              ...(toResolved.name ? { resolvedName: toResolved.name } : {}),
              ...(toResolved.tokenId ? { resolvedTokenId: toResolved.tokenId } : {}),
            } : {}),
            ...receiptData,
            ...(args.gasInUSDC ? { gasPaidIn: 'USDC, through Circle Paymaster' } : {}),
          },
          { txHash: result.txHash },
        );
      } catch (err) {
        // Above the standard limits but inside the guardian tier (or a stale price), and this process does not
        // co-sign itself: ask the guardian to approve this exact transfer (no key is shared).
        if (client && toResolved && amount !== undefined && isGuardianSatisfiable(err) && !autoSignConfigured()) {
          try {
            const req = await client.requestTransferCosignature(
              { to: toResolved.address, amount, token: args.token as `0x${string}` | undefined },
              fromAccount,
            );
            return waitingForGuardian(req, {
              refusedBecause: err instanceof Error ? err.message : String(err),
              to: toResolved.address,
              amount: args.amount,
              token: args.token ? args.token : getNativeSymbol(resolveChain(args.chain)),
            });
          } catch (reqErr) {
            const why = reqErr instanceof Error ? reqErr.message : String(reqErr);
            return guardianRequiredError(
              `${err instanceof Error ? err.message : 'Transfer amount exceeds your standard spending limit.'} The approval request could not be sent to the guardian: ${why}`,
              {
                operation: 'transfer',
                amount: `${args.amount} ${args.token ? 'tokens' : getNativeSymbol(resolveChain(args.chain))}`,
                limit: 'Check with azeth_get_guardrails',
              },
            );
          }
        }
        if (needsGuardianCosign(err)) {
          return guardianRequiredError(
            'Transfer amount exceeds your standard spending limit.',
            {
              operation: 'transfer',
              amount: `${args.amount} ${args.token ? 'tokens' : getNativeSymbol(resolveChain(args.chain))}`,
              limit: 'Check with azeth_get_guardrails',
            },
          );
        }
        return handleError(err);
      } finally {
        try { await client?.destroy(); } catch (e) { process.stderr.write(`[azeth-mcp] destroy error: ${e instanceof Error ? e.message : String(e)}\n`); }
      }
    },
  );
}
