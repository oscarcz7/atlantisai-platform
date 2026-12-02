import { Module } from '@nestjs/common';
import { AccessModule } from '../access/access.module.js';
import { BillingModule } from '../billing/billing.module.js';
import { ReservationsModule } from '../reservations/reservations.module.js';
import { MessagingController } from './messaging.controller.js';
import { InboundService } from './inbound.service.js';
import { InboundReplyService } from './inbound-reply.service.js';
import { CONVERSATION_AGENT } from './conversation-agent.js';
import { createConversationAgent } from './claude-conversation-agent.js';
import { PendingBookingStore } from './reservation-tools.js';
import { PAYMENT_PROOF_EXTRACTOR, createPaymentProofExtractor } from './payment-proof-extractor.js';
import { WHATSAPP_SENDER, WhatsAppClient } from './whatsapp-client.js';

@Module({
  imports: [AccessModule, ReservationsModule, BillingModule],
  controllers: [MessagingController],
  providers: [
    InboundService,
    InboundReplyService,
    PendingBookingStore,
    { provide: PAYMENT_PROOF_EXTRACTOR, useFactory: () => createPaymentProofExtractor(process.env) },
    { provide: CONVERSATION_AGENT, useFactory: () => createConversationAgent(process.env) },
    { provide: WHATSAPP_SENDER, useFactory: () => new WhatsAppClient(process.env['WA_ACCESS_TOKEN']) },
  ],
  exports: [InboundService],
})
export class MessagingModule {}
