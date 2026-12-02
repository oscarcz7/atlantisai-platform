import { describe, expect, it } from 'vitest';
import { reservationLedgerRef } from './arrears.js';
import { reverseUnpaidCleaningCharge } from './reservation-ledger.js';

function fakeTx(opts: { paid?: boolean; postedCleaning?: number }) {
  const created: Array<{ data: Record<string, unknown> }> = [];
  const tx = {
    ledgerEntry: {
      findFirst: async () => (opts.paid ? { id: 'pay-1' } : null),
      aggregate: async () => ({ _sum: { amountCents: opts.postedCleaning ?? null } }),
      create: async (args: { data: Record<string, unknown> }) => {
        created.push(args);
        return args.data;
      },
    },
  };
  return { tx: tx as never, created };
}

const params = { tenantId: 't1', unitId: 'u1', reservationId: 'r1', now: new Date('2026-12-02T10:00:00Z') };

describe('reverseUnpaidCleaningCharge (ADR-0008)', () => {
  it('reverses the posted cleaning charge when nothing has been paid', async () => {
    const { tx, created } = fakeTx({ postedCleaning: 1000 });
    const reversed = await reverseUnpaidCleaningCharge(tx, params);
    expect(reversed).toBe(1000);
    expect(created).toHaveLength(1);
    expect(created[0]!.data).toMatchObject({ type: 'CLEANING', amountCents: -1000, reference: reservationLedgerRef('r1') });
  });

  it('keeps the charge once any payment is recorded (non-refundable, C03)', async () => {
    const { tx, created } = fakeTx({ paid: true, postedCleaning: 1000 });
    expect(await reverseUnpaidCleaningCharge(tx, params)).toBe(0);
    expect(created).toHaveLength(0);
  });

  it('does nothing when no cleaning charge was posted', async () => {
    const { tx, created } = fakeTx({ postedCleaning: 0 });
    expect(await reverseUnpaidCleaningCharge(tx, params)).toBe(0);
    expect(created).toHaveLength(0);
  });
});
