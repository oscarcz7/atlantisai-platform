import { Module } from '@nestjs/common';
import { MessagingController } from './messaging.controller.js';
import { InboundService } from './inbound.service.js';
import { InboundReplyService } from './inbound-reply.service.js';
import { CONVERSATION_AGENT, PlaceholderConversationAgent } from './conversation-agent.js';
import { WHATSAPP_SENDER, WhatsAppClient } from './whatsapp-client.js';

@Module({
  controllers: [MessagingController],
  providers: [
    InboundService,
    InboundReplyService,
    { provide: CONVERSATION_AGENT, useClass: PlaceholderConversationAgent },
    { provide: WHATSAPP_SENDER, useFactory: () => new WhatsAppClient(process.env['WA_ACCESS_TOKEN']) },
  ],
  exports: [InboundService],
})
export class MessagingModule {}
