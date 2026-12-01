import { Module } from '@nestjs/common';
import { MessagingController } from './messaging.controller.js';
import { InboundService } from './inbound.service.js';

@Module({
  controllers: [MessagingController],
  providers: [InboundService],
  exports: [InboundService],
})
export class MessagingModule {}
