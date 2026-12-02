import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import { JOB_QUEUE_TOKEN, type JobQueue } from '../../common/queue/job-queue.interface.js';
import { ReservationsService } from './reservations.service.js';

export const OCCUPANCY_END_QUEUE = 'occupancies.release-ended';

/** Every 15 minutes: occupancies past their validTo lose access to their unit's future bookings. */
@Injectable()
export class OccupancyEndScheduler implements OnApplicationBootstrap {
  private readonly logger = new Logger(OccupancyEndScheduler.name);

  constructor(
    @Inject(JOB_QUEUE_TOKEN) private readonly queue: JobQueue,
    @Inject(ReservationsService) private readonly reservations: ReservationsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if (process.env['NODE_ENV'] === 'test' || process.env['DISABLE_SCHEDULERS'] === 'true') return;
    try {
      await this.queue.work(OCCUPANCY_END_QUEUE, async () => {
        const cancelled = await this.reservations.releaseEndedOccupanciesAllTenants();
        if (cancelled > 0) {
          this.logger.log(JSON.stringify({ event: 'occupancies.released', cancelled }));
        }
      });
      await this.queue.schedule(OCCUPANCY_END_QUEUE, '*/15 * * * *');
    } catch (err) {
      // Never block API startup because of the scheduler.
      this.logger.error(
        JSON.stringify({ event: 'scheduler.init_failed', message: err instanceof Error ? err.message : String(err) }),
      );
    }
  }
}
