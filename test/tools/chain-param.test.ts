import { describe, it, expect } from 'vitest';
import { createMockMcpServer } from '../helpers.js';
import { registerAccountTools } from '../../src/tools/account.js';
import { registerAgreementTools } from '../../src/tools/agreements.js';
import { registerGuardianApprovalTools } from '../../src/tools/guardian-approval.js';
import { registerGuardianTools } from '../../src/tools/guardian.js';
import { registerMessagingTools } from '../../src/tools/messaging.js';
import { registerPaymentTools } from '../../src/tools/payments.js';
import { registerRegistryTools } from '../../src/tools/registry.js';
import { registerReputationTools } from '../../src/tools/reputation.js';
import { registerTransferTools } from '../../src/tools/transfer.js';

// C4: every tool whose `chain` resolves through resolveChain (which accepts arcTestnet) says so.
describe('MCP chain parameter descriptions (C4)', () => {
  it('list arcTestnet wherever they enumerate the accepted chains', () => {
    const server = createMockMcpServer();
    for (const register of [registerAccountTools, registerAgreementTools, registerGuardianApprovalTools, registerGuardianTools,
      registerMessagingTools, registerPaymentTools, registerRegistryTools, registerReputationTools, registerTransferTools]) register(server);
    const listing = [...server.tools].map(([name, t]) => [name, (t.schema as { shape: Record<string, { description?: string }> }).shape['chain']?.description ?? ''] as const)
      .filter(([, d]) => d.includes('Accepts "base"'));
    expect(listing.length).toBeGreaterThanOrEqual(30);
    expect(listing.filter(([, d]) => !d.includes('"arcTestnet"')).map(([n]) => n)).toEqual([]);
  });
});
