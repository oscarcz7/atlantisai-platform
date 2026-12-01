export const CONVERSATION_AGENT = Symbol('CONVERSATION_AGENT');

export interface ConversationTurn {
  tenantId: string;
  /** Resident's wa_id. Used to identify the person; never logged. */
  fromWaId: string;
  text: string;
}

/**
 * Produces the reply to one resident message. The LLM interprets the message and proposes
 * actions; the code decides what is allowed (ADR-0003).
 */
export interface ConversationAgent {
  reply(turn: ConversationTurn): Promise<string>;
}

/**
 * Placeholder until the Claude-backed agent is wired (needs ANTHROPIC_API_KEY). It never
 * pretends to be an assistant: it says the automatic replies are not active yet.
 */
export class PlaceholderConversationAgent implements ConversationAgent {
  async reply(): Promise<string> {
    return 'Recibimos tu mensaje. El asistente automático todavía no está activo; el equipo de administración te responderá pronto.';
  }
}
