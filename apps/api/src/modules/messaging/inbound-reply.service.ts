import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@noah/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { JOB_QUEUE_TOKEN, type JobQueue } from '../../common/queue/job-queue.interface.js';
import { AccessService } from '../access/access.service.js';
import { BillingService } from '../billing/billing.service.js';
import { ReservationsService } from '../reservations/reservations.service.js';
import { CONVERSATION_AGENT, type ConversationAgent, type ConversationHistoryItem } from './conversation-agent.js';
import { WA_INBOUND_QUEUE } from './inbound.service.js';
import { createReservationTools, PendingBookingStore, type Resident } from './reservation-tools.js';
import { handlePaymentProof } from './payment-proof-flow.js';
import { PAYMENT_PROOF_EXTRACTOR, type PaymentProofExtractor } from './payment-proof-extractor.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from './whatsapp-client.js';

export interface InboundReplyJob {
  tenantId: string;
  waMessageId: string;
  [key: string]: unknown;
}

const NON_TEXT_REPLY = 'Por ahora solo puedo leer mensajes de texto. Escríbeme tu consulta, por favor.';
const NOT_REGISTERED_REPLY =
  'No encontramos tu número registrado en el edificio. Escribe a administración para que te den de alta.';

/**
 * Consumes wa-inbound: produces a reply for each stored resident message and sends it.
 * Only identified residents with an active unit get the booking tools. Free-form replies are
 * valid inside the 24-hour window that the resident's message opens; a job that runs after
 * that window fails and is not retried into a new send.
 */
@Injectable()
export class InboundReplyService implements OnApplicationBootstrap {
  private readonly logger = new Logger(InboundReplyService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(CONVERSATION_AGENT) private readonly agent: ConversationAgent,
    @Inject(WHATSAPP_SENDER) private readonly sender: WhatsAppSender,
    @Inject(ReservationsService) private readonly reservations: ReservationsService,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(PendingBookingStore) private readonly pending: PendingBookingStore,
    @Inject(BillingService) private readonly billing: BillingService,
    @Inject(PAYMENT_PROOF_EXTRACTOR) private readonly extractor: PaymentProofExtractor,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULERS'] === 'true') return;
    try {
      await this.queue.work(WA_INBOUND_QUEUE, async (payload) => this.handle(payload as InboundReplyJob));
    } catch (err) {
      // Never block API startup because of the worker.
      this.logger.error(
        JSON.stringify({ event: 'wa.worker_init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }

  async handle(job: InboundReplyJob): Promise<void> {
    const ctx: TenantContext = { tenantId: job.tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: job.tenantId },
      select: { whatsappPhoneNumberId: true },
    });
    const inbound = await this.prisma.withTenant(ctx, async (tx) => {
      const rows = await tx.$queryRaw<
        Array<{
          from_wa_id: string;
          message_type: string;
          body_text: string | null;
          processed_at: Date | null;
          media_id: string | null;
          media_mime: string | null;
        }>
      >`SELECT from_wa_id, message_type, body_text, processed_at, media_id, media_mime FROM wa_messages
        WHERE wa_message_id = ${job.waMessageId} AND direction = 'INBOUND'`;
      return rows[0];
    });

    // Already answered (retry after a crash) or unknown: nothing to do.
    if (!inbound || inbound.processed_at) return;
    if (!tenant?.whatsappPhoneNumberId) throw new Error('tenant sin número de WhatsApp');

    const phoneNumberId = tenant.whatsappPhoneNumberId;
    const resident = await this.findResident(job.tenantId, inbound.from_wa_id, phoneNumberId);

    const text = await this.replyFor(job, inbound, resident);

    const outboundId = await this.sender.sendText({ phoneNumberId, to: inbound.from_wa_id, body: text });

    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.$executeRaw`INSERT INTO wa_messages
          (id, tenant_id, wa_message_id, direction, from_wa_id, message_type, body_text, message_timestamp)
        VALUES (${generateUuidV7()}::uuid, ${job.tenantId}::uuid, ${outboundId}, 'OUTBOUND',
          ${inbound.from_wa_id}, 'text', ${text}, now())
        ON CONFLICT (tenant_id, wa_message_id) DO NOTHING`;
      await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
        WHERE wa_message_id = ${job.waMessageId} AND direction = 'INBOUND'`;
    });

    this.logger.log(JSON.stringify({ event: 'wa.reply_sent', tenantId: job.tenantId, resident: Boolean(resident) }));
  }

  private async replyFor(
    job: InboundReplyJob,
    inbound: {
      from_wa_id: string;
      message_type: string;
      body_text: string | null;
      media_id: string | null;
      media_mime: string | null;
    },
    resident: Resident | null,
  ): Promise<string> {
    if (!resident) return NOT_REGISTERED_REPLY;
    if (inbound.message_type === 'image') {
      return handlePaymentProof(
        { prisma: this.prisma, billing: this.billing, extractor: this.extractor, sender: this.sender },
        resident,
        { waMessageId: job.waMessageId, mediaId: inbound.media_id, mediaMime: inbound.media_mime },
      );
    }
    if (inbound.message_type !== 'text' || !inbound.body_text) return NON_TEXT_REPLY;
    const tools = createReservationTools(
      { prisma: this.prisma, reservations: this.reservations, access: this.access, sender: this.sender, pending: this.pending },
      resident,
      job.waMessageId,
    );
    const direct = await tools.preempt?.(inbound.body_text);
    if (direct) return direct;
    const history = await this.loadHistory(job.tenantId, inbound.from_wa_id, job.waMessageId);
    return this.agent.reply({
      tenantId: job.tenantId,
      fromWaId: inbound.from_wa_id,
      text: inbound.body_text,
      tools,
      history,
    });
  }

  /** Last messages of this conversation (both directions) from the past 30 minutes, oldest first. */
  private async loadHistory(tenantId: string, waId: string, currentWaMessageId: string): Promise<ConversationHistoryItem[]> {
    const ctx: TenantContext = { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
    const rows = await this.prisma.withTenant(ctx, (tx) =>
      tx.$queryRaw<Array<{ direction: string; body_text: string }>>`
        SELECT direction, body_text FROM wa_messages
        WHERE from_wa_id = ${waId} AND wa_message_id <> ${currentWaMessageId}
          AND body_text IS NOT NULL AND received_at > now() - interval '30 minutes'
        ORDER BY received_at DESC LIMIT 10`,
    );
    return rows
      .reverse()
      .map((r) => ({ role: r.direction === 'INBOUND' ? ('user' as const) : ('assistant' as const), text: r.body_text }));
  }

  /** Looks the sender up by phone (stored as E.164 with "+") within the building; null if not a resident. */
  private async findResident(tenantId: string, waId: string, phoneNumberId: string): Promise<Resident | null> {
    const ctx: TenantContext = { tenantId, actorType: 'PERSON', actorId: 'whatsapp', channel: 'WHATSAPP' };
    const person = await this.prisma.withTenant(ctx, (tx) =>
      tx.person.findFirst({
        where: { tenantId, waPhone: `+${waId}`, isActive: true },
        select: {
          id: true,
          fullName: true,
          occupancies: { where: { validTo: null }, select: { unitId: true }, take: 1 },
        },
      }),
    );
    const occupancy = person?.occupancies[0];
    if (!person || !occupancy) return null;
    return {
      tenantId,
      waId,
      phoneNumberId,
      personId: person.id,
      unitId: occupancy.unitId,
      fullName: person.fullName,
    };
  }
}
