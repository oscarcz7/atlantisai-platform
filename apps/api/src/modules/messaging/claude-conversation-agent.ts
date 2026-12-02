import Anthropic from '@anthropic-ai/sdk';
import { Logger } from '@nestjs/common';
import {
  type ConversationAgent,
  type ConversationTools,
  type ConversationTurn,
  PlaceholderConversationAgent,
} from './conversation-agent.js';

/** Default model for the building agent (PoC: Sonnet 5.5; change with WA_AGENT_MODEL). */
export const DEFAULT_AGENT_MODEL = 'claude-sonnet-5-5';

/** Upper bound for one WhatsApp reply; keeps answers short and cost predictable. */
const MAX_REPLY_TOKENS = 600;
/** Upper bound of tool rounds per resident message, so a loop cannot run up the bill. */
const MAX_TOOL_ROUNDS = 5;

export const AGENT_SYSTEM_PROMPT = [
  'Eres el asistente de WhatsApp de un edificio residencial.',
  'Responde en el idioma del residente, en mensajes breves y claros.',
  'Puedes consultar disponibilidad y preparar reservas de áreas comunes con las herramientas.',
  'Para ver reservas usa list_my_reservations. Para cancelar, usa propose_cancellation y pide un sí o no. Para reenviar un pase, usa resend_pass.',
  'Las referencias internas (ref) son solo para las herramientas: nunca las muestres al residente.',
  'Cuando el residente quiera reservar, usa propose_booking (no check_availability): es la única forma de guardar la propuesta para su confirmación.',
  'Después de propose_booking, muestra al residente área, fecha, hora y duración, y pide que responda sí o no.',
  'Nunca digas que una reserva está hecha si la herramienta no lo confirma.',
  'Usa confirm_booking solo cuando el residente acepte la propuesta en su último mensaje.',
  'No tienes acceso a pagos, saldos ni a otros datos: si preguntan por eso, di que el equipo de administración lo confirmará.',
  'Nunca inventes montos, fechas, horarios ni disponibilidad: usa las herramientas.',
  'Si la persona pide hablar con alguien, indícale que el equipo le responderá por este mismo chat.',
].join(' ');

type MessagesClient = Pick<Anthropic, 'messages'>;

const logger = new Logger('ClaudeConversationAgent');

/** Today's date in Ecuador (YYYY-MM-DD), so "mañana" and "el sábado" resolve correctly. */
export function todayInEcuador(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Guayaquil', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/**
 * Anthropic needs alternating roles starting with "user". Consecutive messages of the same role
 * are merged, leading assistant turns are dropped, and the current message always comes last.
 */
export function buildMessages(
  history: Array<{ role: 'user' | 'assistant'; text: string }>,
  current: string,
): Anthropic.MessageParam[] {
  const merged: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  for (const item of [...history, { role: 'user' as const, text: current }]) {
    const text = item.text.trim();
    if (!text) continue;
    const last = merged[merged.length - 1];
    if (last && last.role === item.role) last.text += `\n${text}`;
    else merged.push({ role: item.role, text });
  }
  while (merged.length && merged[0]!.role === 'assistant') merged.shift();
  return merged.map((m) => ({ role: m.role, content: m.text }));
}

function textOf(content: Anthropic.ContentBlock[]): string {
  return content
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('\n')
    .trim();
}

export class ClaudeConversationAgent implements ConversationAgent {
  constructor(
    private readonly client: MessagesClient,
    private readonly model: string = DEFAULT_AGENT_MODEL,
  ) {}

  async reply(turn: ConversationTurn): Promise<string> {
    const messages = buildMessages(turn.history ?? [], turn.text);
    const tools = turn.tools;

    for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: MAX_REPLY_TOKENS,
        system: `${AGENT_SYSTEM_PROMPT} Hoy es ${todayInEcuador()} (hora de Ecuador).`,
        messages,
        ...(tools ? { tools: tools.definitions as unknown as Anthropic.Tool[] } : {}),
      });

      if (!tools || response.stop_reason !== 'tool_use') {
        const text = textOf(response.content);
        if (!text) throw new Error('el modelo devolvió una respuesta vacía');
        return text;
      }

      messages.push({ role: 'assistant', content: response.content });
      messages.push({ role: 'user', content: await runToolUses(tools, response.content) });
    }
    throw new Error('el agente excedió el número de rondas de herramientas');
  }
}

async function runToolUses(
  tools: ConversationTools,
  content: Anthropic.ContentBlock[],
): Promise<Anthropic.ToolResultBlockParam[]> {
  const results: Anthropic.ToolResultBlockParam[] = [];
  for (const block of content) {
    if (block.type !== 'tool_use') continue;
    try {
      const output = await tools.run(block.name, block.input);
      logger.log(JSON.stringify({ event: 'wa.tool', name: block.name, ok: true }));
      results.push({ type: 'tool_result', tool_use_id: block.id, content: output });
    } catch {
      logger.warn(JSON.stringify({ event: 'wa.tool', name: block.name, ok: false }));
      // Never echo internal errors to the model or the resident.
      results.push({
        type: 'tool_result',
        tool_use_id: block.id,
        content: 'Error interno al procesar la solicitud. Indica al residente que el equipo lo revisará.',
        is_error: true,
      });
    }
  }
  return results;
}

/**
 * Chooses the agent from the environment: Claude when ANTHROPIC_API_KEY is set, otherwise the
 * placeholder so the webhook still answers. Never logs the key or the messages.
 */
export function createConversationAgent(env: NodeJS.ProcessEnv): ConversationAgent {
  const apiKey = env['ANTHROPIC_API_KEY'];
  if (!apiKey) return new PlaceholderConversationAgent();
  return new ClaudeConversationAgent(new Anthropic({ apiKey }), env['WA_AGENT_MODEL'] || DEFAULT_AGENT_MODEL);
}
