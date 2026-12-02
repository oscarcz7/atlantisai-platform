export const CONVERSATION_AGENT = Symbol('CONVERSATION_AGENT');

export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: { type: 'object'; properties: Record<string, unknown>; required?: string[] };
}

/** Tools the model may call for one turn. `run` returns the text the model reads back. */
export interface ConversationTools {
  definitions: ToolDefinition[];
  run(name: string, input: unknown): Promise<string>;
  /**
   * Answers a message in code before the model is called (e.g. a yes/no to a pending proposal).
   * Returns null when the model should handle the message.
   */
  preempt?(text: string): Promise<string | null>;
}

export interface ConversationHistoryItem {
  role: 'user' | 'assistant';
  text: string;
}

export interface ConversationTurn {
  tenantId: string;
  /** Resident's wa_id. Used to identify the person; never logged. */
  fromWaId: string;
  text: string;
  /** Present when the resident is identified and may book; absent for anonymous contacts. */
  tools?: ConversationTools;
  /** Recent messages of this resident, oldest first, so follow-ups ("a las 7") have context. */
  history?: ConversationHistoryItem[];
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
