import { encodeFunctionData } from 'viem';
import { AzethError } from '@azeth/common';
import { GuardianModuleAbi } from '@azeth/common/abis';
import type { AzethKit, GuardianCosignRequest } from '@azeth/sdk';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { needsGuardianCosign, success } from './response.js';

/** True when this process co-signs as the guardian itself (AZETH_GUARDIAN_KEY + AZETH_GUARDIAN_AUTO_SIGN=true). */
export function autoSignConfigured(): boolean {
  return !!process.env['AZETH_GUARDIAN_KEY'] && process.env['AZETH_GUARDIAN_AUTO_SIGN']?.toLowerCase() === 'true';
}

/** True when the refusal can be satisfied by the guardian's co-signature: the SDK's transfer check says the amount
 *  fits the guardian tier (or the price is stale), or the operation's simulation reported that it needs the guardian. */
export function isGuardianSatisfiable(err: unknown): boolean {
  if (needsGuardianCosign(err)) return true;
  return err instanceof AzethError && err.code === 'GUARDIAN_REJECTED' && err.details?.['guardianCosignPossible'] === true;
}

/** Tool result for a request sent to the guardian: nothing was sent on-chain yet. */
export function waitingForGuardian(req: GuardianCosignRequest, extra?: Record<string, unknown>): CallToolResult {
  return success({
    status: 'waiting_for_guardian',
    requestId: req.requestId,
    account: req.account,
    guardian: req.guardian,
    operation: req.operation,
    expiresAt: req.expiresAt,
    userOpHash: req.userOpHash,
    ...extra,
    message: `Nothing was sent yet. The operation needs the co-signature of the guardian ${req.guardian}; an approval request was sent to it over XMTP. `
      + `It expires at ${req.expiresAt}; another operation from this account before then makes it void.`,
    next: [
      'Guardian: azeth_guardian_approve (without arguments lists requests with what each one does; then { "request_id": "...", "decision": "approve" }).',
      `Owner (you): azeth_guardian_status { "request_id": "${req.requestId}" } — sends the co-signed operation once approved.`,
    ],
  });
}

/** Ask the guardian to co-sign a whitelist addition (`setTokenWhitelist` / `setProtocolWhitelist` with `true`). */
export async function requestWhitelistApproval(
  client: AzethKit,
  kind: 'token' | 'protocol',
  address: `0x${string}`,
  account: `0x${string}`,
): Promise<GuardianCosignRequest> {
  const data = encodeFunctionData({
    abi: GuardianModuleAbi,
    functionName: kind === 'token' ? 'setTokenWhitelist' : 'setProtocolWhitelist',
    args: [address, true],
  });
  return client.requestGuardianCosignature(
    { to: client.addresses.guardianModule, value: 0n, data },
    {
      account,
      operation: { type: 'whitelist_add', description: `Allow ${kind} ${address} on account ${account}`, to: address },
      reason: 'WHITELIST_ADDITION',
    },
  );
}
