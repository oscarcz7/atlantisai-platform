import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module.js';
import { ReservationsModule } from '../reservations/reservations.module.js';
import { CadastreController } from './cadastre.controller.js';
import { CadastreService } from './cadastre.service.js';

@Module({
  imports: [AuthModule, ReservationsModule],
  controllers: [CadastreController],
  providers: [CadastreService],
  exports: [CadastreService],
})
export class CadastreModule {}
