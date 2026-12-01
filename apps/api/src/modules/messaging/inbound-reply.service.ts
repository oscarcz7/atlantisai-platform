import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { generateUuidV7, type TenantContext } from '@noah/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import { JOB_QUEUE_TOKEN, type JobQueue } from '../../common/queue/job-queue.interface.js';
import { CONVERSATION_AGENT, type ConversationAgent } from './conversation-agent.js';
import { WA_INBOUND_QUEUE } from './inbound.service.js';
import { WHATSAPP_SENDER, type WhatsAppSender } from './whatsapp-client.js';

export interface InboundReplyJob {
  tenantId: string;
  waMessageId: string;
  [key: string]: unknown;
}

const NON_TEXT_REPLY = 'Por ahora solo puedo leer mensajes de texto. Escríbeme tu consulta, por favor.';

/**
 * Consumes wa-inbound: produces a reply for each stored resident message and sends it.
 * Free-form replies are only valid inside the 24-hour window, which the resident's message
 * opens; a job that runs after that window fails and is not retried into a new send.
 */
@Injectable()
export class InboundReplyService implements OnApplicationBootstrap {
  private readonly logger = new Logger(InboundReplyService.name);

  constructor(
    @Inject(PrismaService) private readonly prisma: PrismaService,
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(CONVERSATION_AGENT) private readonly agent: ConversationAgent,
    @Inject(WHATSAPP_SENDER) private readonly sender: WhatsAppSender,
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
        Array<{ from_wa_id: string; message_type: string; body_text: string | null; processed_at: Date | null }>
      >`SELECT from_wa_id, message_type, body_text, processed_at FROM wa_messages
        WHERE wa_message_id = ${job.waMessageId} AND direction = 'INBOUND'`;
      return rows[0];
    });

    // Already answered (retry after a crash) or unknown: nothing to do.
    if (!inbound || inbound.processed_at) return;
    if (!tenant?.whatsappPhoneNumberId) throw new Error('tenant sin número de WhatsApp');

    const text =
      inbound.message_type === 'text' && inbound.body_text
        ? await this.agent.reply({ tenantId: job.tenantId, fromWaId: inbound.from_wa_id, text: inbound.body_text })
        : NON_TEXT_REPLY;

    const outboundId = await this.sender.sendText({
      phoneNumberId: tenant.whatsappPhoneNumberId,
      to: inbound.from_wa_id,
      body: text,
    });

    await this.prisma.withTenant(ctx, async (tx) => {
      await tx.$executeRaw`INSERT INTO wa_messages
          (id, tenant_id, wa_message_id, direction, from_wa_id, message_type, body_text, message_timestamp)
        VALUES (${generateUuidV7()}::uuid, ${job.tenantId}::uuid, ${outboundId}, 'OUTBOUND',
          ${inbound.from_wa_id}, 'text', ${text}, now())
        ON CONFLICT (tenant_id, wa_message_id) DO NOTHING`;
      await tx.$executeRaw`UPDATE wa_messages SET processed_at = now()
        WHERE wa_message_id = ${job.waMessageId} AND direction = 'INBOUND'`;
    });

    this.logger.log(JSON.stringify({ event: 'wa.reply_sent', tenantId: job.tenantId }));
  }
}
