import { describe, expect, it } from 'vitest';
import { ConversationContextService } from './conversation-context.service.js';

describe('ConversationContextService', () => {
  it('builds and caches the building static context including amenities catalog', async () => {
    let tenantLookups = 0;
    const prisma = {
      tenant: {
        findUnique: async () => {
          tenantLookups++;
          return {
            name: 'Edificio NOAH',
            timezone: 'America/Guayaquil',
            contacts: { admin: '+593984555922' },
            officeHours: { whatsapp: { days: 'MON-FRI', open: '09:00', close: '17:00' } },
          };
        },
      },
      withTenant: async (_ctx: unknown, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          amenity: {
            findMany: async () => [
              {
                code: 'GYM',
                name: 'Gimnasio',
                mode: 'SHARED',
                capacity: 12,
                maxDurationMinutes: 120,
                cleaningFeeCents: 0,
                schedule: { all: { open: '06:00', close: '22:00' } },
              },
              {
                code: 'BBQ',
                name: 'Terraza BBQ',
                mode: 'EXCLUSIVE',
                capacity: 20,
                maxDurationMinutes: 240,
                cleaningFeeCents: 2500,
                schedule: { all: { open: '10:00', close: '23:00' } },
              },
            ],
          },
        }),
    };

    const service = new ConversationContextService(prisma as never);
    const first = await service.getStaticContext('t1', 1_000);
    const second = await service.getStaticContext('t1', 2_000);

    expect(first).toBe(second);
    expect(tenantLookups).toBe(1);
    expect(first).toContain('Edificio: Edificio NOAH');
    expect(first).toContain('[GYM] Gimnasio: compartida, aforo 12, máx 120 min, sin costo, horario 06:00-22:00');
    expect(first).toContain('[BBQ] Terraza BBQ: exclusiva, aforo 20, máx 240 min, limpieza USD 25.00');
  });

  it('builds a compact dynamic context string with resident name, unit and role', () => {
    const service = new ConversationContextService({} as never);
    const out = service.buildDynamicContext({
      fullName: 'Carlos Pérez',
      unitCode: '402',
      unitTypeName: 'Suite',
      role: 'OWNER_RESIDENT',
    });
    expect(out).toBe('Residente: Carlos Pérez | Unidad: 402 (Suite) | Rol: Propietario residente');
  });
});
