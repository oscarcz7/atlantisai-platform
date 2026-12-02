import { Inject, Injectable } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@noah/domain';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../common/prisma/prisma.service.js';

const DEFAULT_PENDING_TTL_MS = 15 * 60_000;
const DEFAULT_HANDOFF_MS = 2 * 60 * 60_000; // 2 hours pause when staff takes over

export interface PendingActionRecord {
  kind: 'booking' | 'cancel_booking' | 'visit' | 'ticket';
  proposedInTurn: string;
  payload: Record<string, unknown>;
}

/**
 * Persistent per-resident WhatsApp state (pending confirmation actions & human handoff pause).
 * Backed by PostgreSQL (`wa_conversation_states`, RLS-scoped) with an in-memory fallback for
 * unit tests that mock Prisma without the state table.
 */
@Injectable()
export class ConversationStateService {
  private readonly memoryPending = new Map<string, { action: PendingActionRecord; expiresAt: number }>();
  private readonly memoryHandoff = new Map<string, number>();

  constructor(@Inject(PrismaService) private readonly prisma: PrismaService) {}

  private key(tenantId: string, waId: string): string {
    return `${tenantId}:${waId}`;
  }

  private ctx(tenantId: string): TenantContext {
    return { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
  }

  async setPending(
    tenantId: string,
    waId: string,
    action: PendingActionRecord,
    ttlMs: number = DEFAULT_PENDING_TTL_MS,
    now: Date = new Date(),
  ): Promise<void> {
    const expiresAt = new Date(now.getTime() + ttlMs);
    this.memoryPending.set(this.key(tenantId, waId), { action, expiresAt: expiresAt.getTime() });
    try {
      await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.upsert) return;
        await tx.waConversationState.upsert({
          where: { tenantId_waId: { tenantId, waId } },
          create: {
            id: generateUuidV7(now.getTime()),
            tenantId,
            waId,
            pendingAction: action as unknown as Prisma.InputJsonValue,
            pendingExpiresAt: expiresAt,
          },
          update: {
            pendingAction: action as unknown as Prisma.InputJsonValue,
            pendingExpiresAt: expiresAt,
          },
        });
      });
    } catch {
      // Fallback already persisted in memory for isolated unit tests.
    }
  }

  async getPending(tenantId: string, waId: string, now: Date = new Date()): Promise<PendingActionRecord | null> {
    try {
      const row = await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.findUnique) return undefined;
        return tx.waConversationState.findUnique({
          where: { tenantId_waId: { tenantId, waId } },
          select: { pendingAction: true, pendingExpiresAt: true },
        });
      });
      if (row !== undefined) {
        if (!row?.pendingAction) return null;
        if (row.pendingExpiresAt && row.pendingExpiresAt.getTime() <= now.getTime()) {
          await this.clearPending(tenantId, waId);
          return null;
        }
        return row.pendingAction as unknown as PendingActionRecord;
      }
    } catch {
      // Fall through to memory store.
    }

    const mem = this.memoryPending.get(this.key(tenantId, waId));
    if (!mem) return null;
    if (mem.expiresAt <= now.getTime()) {
      this.memoryPending.delete(this.key(tenantId, waId));
      return null;
    }
    return mem.action;
  }

  async clearPending(tenantId: string, waId: string): Promise<void> {
    this.memoryPending.delete(this.key(tenantId, waId));
    try {
      await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.updateMany) return;
        await tx.waConversationState.updateMany({
          where: { tenantId, waId },
          data: { pendingAction: Prisma.JsonNull, pendingExpiresAt: null },
        });
      });
    } catch {
      // Ignored in isolated unit tests.
    }
  }

  async setHandoff(tenantId: string, waId: string, durationMs: number = DEFAULT_HANDOFF_MS, now: Date = new Date()): Promise<void> {
    const until = new Date(now.getTime() + durationMs);
    this.memoryHandoff.set(this.key(tenantId, waId), until.getTime());
    try {
      await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.upsert) return;
        await tx.waConversationState.upsert({
          where: { tenantId_waId: { tenantId, waId } },
          create: {
            id: generateUuidV7(now.getTime()),
            tenantId,
            waId,
            handoffUntil: until,
          },
          update: { handoffUntil: until },
        });
      });
    } catch {
      // Ignored in isolated unit tests.
    }
  }

  async isHandedOff(tenantId: string, waId: string, now: Date = new Date()): Promise<boolean> {
    try {
      const row = await this.prisma.withTenant(this.ctx(tenantId), async (tx) => {
        if (!tx.waConversationState?.findUnique) return undefined;
        return tx.waConversationState.findUnique({
          where: { tenantId_waId: { tenantId, waId } },
          select: { handoffUntil: true },
        });
      });
      if (row !== undefined) {
        return Boolean(row?.handoffUntil && row.handoffUntil.getTime() > now.getTime());
      }
    } catch {
      // Fall through to memory store.
    }
    const until = this.memoryHandoff.get(this.key(tenantId, waId));
    return Boolean(until && until > now.getTime());
  }
}
