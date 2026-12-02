import { DomainError, type TenantContext } from '@noah/domain';
import { PrismaService } from '../../common/prisma/prisma.service.js';
import type { AccessService } from '../access/access.service.js';
import type { ReservationsService } from '../reservations/reservations.service.js';
import type { ConversationTools, ToolDefinition } from './conversation-agent.js';
import type { WhatsAppSender } from './whatsapp-client.js';

/** Ecuador has no DST; the building's timezone is fixed at UTC-5 for the PoC. */
const LOCAL_OFFSET = '-05:00';
const PENDING_TTL_MS = 15 * 60_000;
const MIN_DURATION = 30;
const MAX_DURATION = 240;

export interface Resident {
  tenantId: string;
  waId: string;
  phoneNumberId: string;
  personId: string;
  unitId: string;
  fullName: string;
}

interface PendingBooking {
  amenityId: string;
  amenityName: string;
  startsAt: string;
  endsAt: string;
  /** Inbound message id that produced the proposal: confirmation must come in a later message. */
  proposedInTurn: string;
  createdAt: number;
  /** Cleaning charge in cents, shown before the yes and posted to the unit account on confirmation. */
  totalCents: number;
}

/** Per-resident proposals waiting for a yes. In memory on purpose: a restart drops pending proposals. */
export class PendingBookingStore {
  private readonly items = new Map<string, PendingBooking>();

  private key(tenantId: string, waId: string): string {
    return `${tenantId}:${waId}`;
  }

  set(tenantId: string, waId: string, booking: PendingBooking): void {
    this.items.set(this.key(tenantId, waId), booking);
  }

  get(tenantId: string, waId: string, now = Date.now()): PendingBooking | undefined {
    const item = this.items.get(this.key(tenantId, waId));
    if (!item) return undefined;
    if (now - item.createdAt > PENDING_TTL_MS) {
      this.items.delete(this.key(tenantId, waId));
      return undefined;
    }
    return item;
  }

  clear(tenantId: string, waId: string): void {
    this.items.delete(this.key(tenantId, waId));
  }
}

interface ReservationToolDeps {
  prisma: PrismaService;
  reservations: ReservationsService;
  access: AccessService;
  sender: WhatsAppSender;
  pending: PendingBookingStore;
  now?: () => Date;
}

export const RESERVATION_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'check_availability',
    description:
      'Consulta si un área común está libre en una fecha y horario. No reserva nada. Usa fecha YYYY-MM-DD y hora de inicio HH:MM en hora de Ecuador.',
    input_schema: {
      type: 'object',
      properties: {
        amenity_code: { type: 'string', description: 'Código del área, por ejemplo GYM o COWORKING.' },
        date: { type: 'string', description: 'Fecha YYYY-MM-DD.' },
        start_time: { type: 'string', description: 'Hora de inicio HH:MM (24 h).' },
        duration_minutes: { type: 'integer', description: `Duración en minutos, entre ${MIN_DURATION} y ${MAX_DURATION}, múltiplo de 30.` },
      },
      required: ['amenity_code', 'date', 'start_time', 'duration_minutes'],
    },
  },
  {
    name: 'propose_booking',
    description:
      'Prepara una reserva para que el residente la confirme. Verifica disponibilidad pero NO reserva. Úsala cuando el residente pide reservar; luego pídele que responda sí o no.',
    input_schema: {
      type: 'object',
      properties: {
        amenity_code: { type: 'string' },
        date: { type: 'string' },
        start_time: { type: 'string' },
        duration_minutes: { type: 'integer' },
      },
      required: ['amenity_code', 'date', 'start_time', 'duration_minutes'],
    },
  },
  {
    name: 'confirm_booking',
    description:
      'Crea la reserva propuesta y envía el pase QR por WhatsApp. Úsala SOLO si el residente aceptó explícitamente la última propuesta en su último mensaje. No tiene parámetros.',
    input_schema: { type: 'object', properties: {} },
  },
];

interface SlotInput {
  amenity_code: string;
  date: string;
  start_time: string;
  duration_minutes: number;
}

function parseSlot(input: unknown, now: Date): { ok: true; slot: SlotInput; startsAt: string; endsAt: string } | { ok: false; message: string } {
  const i = input as Partial<SlotInput> | null;
  if (!i || typeof i.amenity_code !== 'string' || !i.amenity_code.trim()) {
    return { ok: false, message: 'Falta el área (amenity_code).' };
  }
  if (typeof i.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(i.date)) {
    return { ok: false, message: 'La fecha debe tener formato YYYY-MM-DD.' };
  }
  if (typeof i.start_time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(i.start_time)) {
    return { ok: false, message: 'La hora debe tener formato HH:MM.' };
  }
  const dur = i.duration_minutes;
  if (typeof dur !== 'number' || !Number.isInteger(dur) || dur < MIN_DURATION || dur > MAX_DURATION || dur % 30 !== 0) {
    return { ok: false, message: `La duración debe ser múltiplo de 30 entre ${MIN_DURATION} y ${MAX_DURATION} minutos.` };
  }
  const start = new Date(`${i.date}T${i.start_time}:00${LOCAL_OFFSET}`);
  if (Number.isNaN(start.getTime())) return { ok: false, message: 'La fecha u hora no es válida.' };
  if (start.getTime() <= now.getTime()) return { ok: false, message: 'Ese horario ya pasó. Indica otra fecha u hora.' };
  const end = new Date(start.getTime() + dur * 60_000);
  return {
    ok: true,
    slot: { amenity_code: i.amenity_code.trim().toUpperCase(), date: i.date, start_time: i.start_time, duration_minutes: dur },
    startsAt: start.toISOString(),
    endsAt: end.toISOString(),
  };
}

function usd(cents: number): string {
  return `USD ${(cents / 100).toFixed(2)}`;
}

/** Cost sentence for proposals: the charge is a payable balance of the unit (ADR-0008). */
function costLine(totalCents: number): string {
  if (totalCents <= 0) return '';
  return ` Costo de limpieza: ${usd(totalCents)}, que se agrega como cuenta por pagar de tu unidad.`;
}

/** Building bank accounts as plain text; the stored shape is free-form JSON. */
export function formatBankAccounts(accounts: unknown): string {
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return 'Administración te enviará los datos para pagar.';
  }
  const lines = accounts.map((a) =>
    Object.values(a as Record<string, unknown>)
      .filter((v): v is string | number => typeof v === 'string' || typeof v === 'number')
      .join(' · '),
  );
  return `Cuentas del edificio: ${lines.filter(Boolean).join(' | ')}.`;
}

/** "miércoles 2 de diciembre, 18:00 a 19:00" in Ecuador time. */
function formatWhen(startsAt: string, endsAt: string): string {
  const day = new Intl.DateTimeFormat('es-EC', { timeZone: 'America/Guayaquil', weekday: 'long', day: 'numeric', month: 'long' });
  const hour = new Intl.DateTimeFormat('es-EC', { timeZone: 'America/Guayaquil', hour: '2-digit', minute: '2-digit', hour12: false });
  const start = new Date(startsAt);
  return `${day.format(start)}, ${hour.format(start)} a ${hour.format(new Date(endsAt))}`;
}

function formatSlot(slot: SlotInput, amenityName: string): string {
  return `${amenityName} el ${slot.date} de ${slot.start_time} durante ${slot.duration_minutes} minutos`;
}

/**
 * Tools the agent can use for one resident. Every rule that matters (availability, the
 * confirmation gate, the resident's own unit) is enforced here, not by the model.
 */
export function createReservationTools(deps: ReservationToolDeps, resident: Resident, turnId: string): ConversationTools {
  const now = () => (deps.now ? deps.now() : new Date());
  const ctx: TenantContext = { tenantId: resident.tenantId, actorType: 'PERSON', actorId: resident.personId, channel: 'WHATSAPP' };

  async function findAmenity(code: string): Promise<{ id: string; name: string } | null> {
    return deps.prisma.withTenant(ctx, async (tx) => {
      const amenity = await tx.amenity.findFirst({
        where: { tenantId: resident.tenantId, code },
        select: { id: true, name: true },
      });
      return amenity ?? null;
    });
  }

  async function checkSlot(
    slot: SlotInput,
    startsAt: string,
    endsAt: string,
    amenityId: string,
  ): Promise<{ problem: string | null; totalCents: number }> {
    const result = await deps.reservations.simulate(ctx, {
      unitId: resident.unitId,
      personId: resident.personId,
      amenityIds: [amenityId],
      startsAt,
      endsAt,
      declaredAttendees: 1,
    }, now());
    if (!result.ok) return { problem: result.message, totalCents: 0 };
    return { problem: null, totalCents: result.totalCents };
  }

  /** Charge posted to the unit account plus how to pay (building bank accounts). */
  async function paymentNote(totalCents: number): Promise<string> {
    if (totalCents <= 0) return '';
    const tenant = await deps.prisma.tenant.findUnique({
      where: { id: resident.tenantId },
      select: { bankAccounts: true },
    });
    return ` Se agregó ${usd(totalCents)} a la cuenta de tu unidad. ${formatBankAccounts(tenant?.bankAccounts)}`;
  }

  async function run(name: string, input: unknown): Promise<string> {
    if (name === 'check_availability') {
      const parsed = parseSlot(input, now());
      if (!parsed.ok) return parsed.message;
      const amenity = await findAmenity(parsed.slot.amenity_code);
      if (!amenity) return `No existe el área ${parsed.slot.amenity_code}.`;
      const { problem, totalCents } = await checkSlot(parsed.slot, parsed.startsAt, parsed.endsAt, amenity.id);
      return problem ?? `Disponible: ${formatSlot(parsed.slot, amenity.name)}.${costLine(totalCents)}`;
    }

    if (name === 'propose_booking') {
      const parsed = parseSlot(input, now());
      if (!parsed.ok) return parsed.message;
      const amenity = await findAmenity(parsed.slot.amenity_code);
      if (!amenity) return `No existe el área ${parsed.slot.amenity_code}.`;
      const { problem, totalCents } = await checkSlot(parsed.slot, parsed.startsAt, parsed.endsAt, amenity.id);
      if (problem) return problem;
      deps.pending.set(resident.tenantId, resident.waId, {
        amenityId: amenity.id,
        amenityName: amenity.name,
        startsAt: parsed.startsAt,
        endsAt: parsed.endsAt,
        proposedInTurn: turnId,
        createdAt: Date.now(),
        totalCents,
      });
      return `Propuesta lista: ${formatSlot(parsed.slot, amenity.name)}.${costLine(totalCents)} Pide al residente que responda sí para confirmar. No está reservado todavía.`;
    }

    if (name === 'confirm_booking') {
      const pending = deps.pending.get(resident.tenantId, resident.waId);
      if (!pending) return 'No hay una propuesta pendiente. Primero usa propose_booking.';
      if (pending.proposedInTurn === turnId) {
        return 'La propuesta fue en este mismo mensaje. Pide al residente que confirme en su siguiente mensaje.';
      }
      let created: { id: string; status: string };
      try {
        created = await deps.reservations.create(ctx, {
          unitId: resident.unitId,
          personId: resident.personId,
          amenityIds: [pending.amenityId],
          startsAt: pending.startsAt,
          endsAt: pending.endsAt,
          declaredAttendees: 1,
          idempotencyKey: `wa-confirm-${turnId}`,
        }, now());
      } catch (err) {
        // The proposal is spent either way; a rejected slot must be reported, not retried blindly.
        deps.pending.clear(resident.tenantId, resident.waId);
        if (err instanceof DomainError) {
          return `No se pudo confirmar la reserva: ${err.message} Ofrece otro horario si el residente quiere.`;
        }
        throw err;
      }
      deps.pending.clear(resident.tenantId, resident.waId);

      if (created.status !== 'CONFIRMED') {
        return 'La reserva quedó pendiente de pago y no se confirmó. Informa al residente que administración le indicará cómo pagar.';
      }
      const when = formatWhen(pending.startsAt, pending.endsAt);
      const note = await paymentNote(pending.totalCents);
      // The reservation already exists: from here on, failures degrade to text and never fail the job.
      let passUrl: string | undefined;
      try {
        const ticket = await deps.access.getReservationTicket(ctx, created.id);
        passUrl = ticket.passUrl;
        const base64 = ticket.qrDataUrl.split(',')[1];
        if (!base64) throw new Error('el ticket no trae imagen QR');
        const mediaId = await deps.sender.uploadImage(resident.phoneNumberId, Buffer.from(base64, 'base64'));
        await deps.sender.sendImage({
          phoneNumberId: resident.phoneNumberId,
          to: resident.waId,
          mediaId,
          caption: `Reserva confirmada: ${pending.amenityName}, ${when}. Presenta este código QR en el lector del área.`,
        });
        return `Reserva confirmada: ${pending.amenityName}, ${when}. El pase QR fue enviado por WhatsApp.${note}`;
      } catch (err) {
        console.warn(JSON.stringify({ event: 'wa.qr_fallback', reason: err instanceof Error ? err.name : 'unknown' }));
        return passUrl
          ? `Reserva confirmada: ${pending.amenityName}, ${when}. No pude enviarte la imagen del QR; abre tu pase aquí: ${passUrl}.${note}`
          : `Reserva confirmada: ${pending.amenityName}, ${when}. No pude enviarte el QR; administración te lo hará llegar.${note}`;
      }
    }

    return `Herramienta desconocida: ${name}.`;
  }

  /**
   * Classifies a reply to a pending proposal. Only clear yes/no answers are decided here; anything
   * that changes the proposal ("a las 7", "mejor el domingo") goes to the model.
   */
  function classifyAnswer(text: string): 'yes' | 'no' | null {
    const words = text
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, ' ')
      .split(/\s+/)
      .filter(Boolean);
    if (words.length === 0) return null;
    const change = ['hora', 'horas', 'mejor', 'cambio', 'cambia', 'cambiar', 'dia', 'manana', 'pasado', 'a', 'las', 'con', 'para'];
    if (words.some((w) => /^\d/.test(w)) || words.some((w) => change.includes(w))) return null;
    const no = ['no', 'cancelar', 'cancela', 'cancelo', 'cancelado', 'anula', 'anular'];
    if (words.some((w) => no.includes(w))) return 'no';
    const yes = [
      'si', 'sip', 'confirmo', 'confirmado', 'confirmada', 'confirmar', 'confirma', 'ok', 'okay', 'dale', 'claro',
      'acepto', 'listo', 'perfecto', 'correcto', 'exacto', 'reservalo', 'adelante', 'vale', 'obvio',
    ];
    return words.some((w) => yes.includes(w)) ? 'yes' : null;
  }

  /**
   * A yes/no to a proposal made in an earlier message is decided here, not by the model: the
   * booking is created only if the resident clearly agreed to what was proposed.
   */
  async function preempt(text: string): Promise<string | null> {
    const pending = deps.pending.get(resident.tenantId, resident.waId, Date.now());
    if (!pending || pending.proposedInTurn === turnId) return null;
    const decision = classifyAnswer(text);
    if (decision === 'yes') {
      try {
        return await run('confirm_booking', {});
      } catch (err) {
        console.warn(JSON.stringify({ event: 'wa.confirm_failed', reason: err instanceof Error ? err.name : 'unknown' }));
        return 'Tuvimos un problema al confirmar tu reserva. Intenta de nuevo en unos minutos.';
      }
    }
    if (decision === 'no') {
      deps.pending.clear(resident.tenantId, resident.waId);
      return 'Listo, no hice ninguna reserva.';
    }
    return null;
  }

  return { definitions: RESERVATION_TOOL_DEFINITIONS, run, preempt };
}

