import { describe, expect, it } from 'vitest';
import {
  buildMessages,
  AGENT_SYSTEM_PROMPT,
  ClaudeConversationAgent,
  DEFAULT_AGENT_MODEL,
  createConversationAgent,
} from './claude-conversation-agent.js';
import { PlaceholderConversationAgent } from './conversation-agent.js';

function fakeClient(content: unknown[]) {
  const calls: unknown[] = [];
  return {
    calls,
    client: {
      messages: {
        create: async (params: unknown) => {
          calls.push(params);
          return { content };
        },
      },
    } as never,
  };
}

describe('ClaudeConversationAgent.reply', () => {
  it('sends the resident text with prompt-cached system blocks, model and reply cap', async () => {
    const { client, calls } = fakeClient([{ type: 'text', text: 'Hola, ¿en qué te ayudo?' }]);
    const agent = new ClaudeConversationAgent(client);

    const reply = await agent.reply({
      tenantId: 't1',
      fromWaId: '593978770599',
      text: 'Hola',
      staticContext: 'Edificio NOAH\nÁreas: GYM (Gimnasio)',
      dynamicContext: 'Residente: Carlos (Dpto 402)',
    });

    expect(reply).toBe('Hola, ¿en qué te ayudo?');
    expect(calls[0]).toMatchObject({
      model: DEFAULT_AGENT_MODEL,
      max_tokens: 550,
      system: [
        {
          type: 'text',
          text: expect.stringContaining(AGENT_SYSTEM_PROMPT),
          cache_control: { type: 'ephemeral' },
        },
        {
          type: 'text',
          text: expect.stringContaining('Residente: Carlos (Dpto 402)'),
        },
      ],
      messages: [{ role: 'user', content: 'Hola' }],
    });
    const firstCall = calls[0] as { system: Array<{ text: string }> };
    expect(firstCall.system[0]!.text).toContain('Edificio NOAH');
  });

  it('joins text blocks and ignores non-text blocks', async () => {
    const { client } = fakeClient([
      { type: 'text', text: 'Primera parte.' },
      { type: 'thinking', thinking: 'interno' },
      { type: 'text', text: 'Segunda parte.' },
    ]);
    const reply = await new ClaudeConversationAgent(client).reply({ tenantId: 't', fromWaId: 'w', text: 'x' });
    expect(reply).toBe('Primera parte.\nSegunda parte.');
  });

  it('fails when the model returns no text, so the job is retried instead of sending an empty message', async () => {
    const { client } = fakeClient([{ type: 'thinking', thinking: 'solo esto' }]);
    await expect(new ClaudeConversationAgent(client).reply({ tenantId: 't', fromWaId: 'w', text: 'x' })).rejects.toThrow(
      'respuesta vacía',
    );
  });

  it('instructs the model never to invent building data and to use warm WhatsApp tone', () => {
    expect(AGENT_SYSTEM_PROMPT).toMatch(/nunca inventes/i);
    expect(AGENT_SYSTEM_PROMPT).toMatch(/cálido|cercano/i);
  });
});

describe('createConversationAgent', () => {
  it('uses the placeholder when there is no API key', () => {
    expect(createConversationAgent({})).toBeInstanceOf(PlaceholderConversationAgent);
  });

  it('uses Claude when ANTHROPIC_API_KEY is set, with the default model', () => {
    const agent = createConversationAgent({ ANTHROPIC_API_KEY: 'sk-ant-test' });
    expect(agent).toBeInstanceOf(ClaudeConversationAgent);
  });
});

describe('ClaudeConversationAgent tool loop', () => {
  it('runs a requested tool, returns its result to the model, then answers', async () => {
    const seen: unknown[] = [];
    const responses = [
      {
        stop_reason: 'tool_use',
        content: [{ type: 'tool_use', id: 'tu1', name: 'check_availability', input: { amenity_code: 'GYM' } }],
      },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Sí, está libre a las 18:00.' }] },
    ];
    const client = {
      messages: {
        create: async (params: { messages: unknown[] }) => {
          seen.push(JSON.parse(JSON.stringify(params.messages)));
          return responses.shift();
        },
      },
    } as never;
    const ran: Array<{ name: string; input: unknown }> = [];
    const tools = {
      definitions: [],
      run: async (name: string, input: unknown) => {
        ran.push({ name, input });
        return 'Disponible: Gimnasio.';
      },
    };

    const reply = await new ClaudeConversationAgent(client).reply({ tenantId: 't', fromWaId: 'w', text: '¿hay gym a las 6?', tools });

    expect(reply).toBe('Sí, está libre a las 18:00.');
    expect(ran).toEqual([{ name: 'check_availability', input: { amenity_code: 'GYM' } }]);
    const second = seen[1] as Array<{ role: string; content: unknown }>;
    expect(second[2]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu1', content: 'Disponible: Gimnasio.' }] });
  });

  it('reports tool failures to the model without leaking the error', async () => {
    const responses = [
      { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'tu2', name: 'confirm_booking', input: {} }] },
      { stop_reason: 'end_turn', content: [{ type: 'text', text: 'Hubo un problema.' }] },
    ];
    let sentToModel: unknown;
    const client = {
      messages: {
        create: async (params: { messages: Array<{ content: unknown }> }) => {
          if (responses.length === 1) sentToModel = params.messages[2]!.content;
          return responses.shift();
        },
      },
    } as never;
    const tools = { definitions: [], run: async () => { throw new Error('secreto interno'); } };

    await new ClaudeConversationAgent(client).reply({ tenantId: 't', fromWaId: 'w', text: 'sí', tools });

    expect(JSON.stringify(sentToModel)).not.toMatch(/secreto interno/);
    expect(JSON.stringify(sentToModel)).toMatch(/is_error":true/);
  });
});

describe('buildMessages (conversation history)', () => {
  it('keeps the current message last and merges consecutive turns of the same role', () => {
    const msgs = buildMessages(
      [
        { role: 'user', text: 'Quiero reservar el gym' },
        { role: 'user', text: 'mañana' },
        { role: 'assistant', text: '¿A qué hora?' },
      ],
      'a las 7',
    );
    expect(msgs).toEqual([
      { role: 'user', content: 'Quiero reservar el gym\nmañana' },
      { role: 'assistant', content: '¿A qué hora?' },
      { role: 'user', content: 'a las 7' },
    ]);
  });

  it('drops leading assistant turns so the conversation starts with the user', () => {
    const msgs = buildMessages([{ role: 'assistant', text: 'Hola' }], 'sí');
    expect(msgs).toEqual([{ role: 'user', content: 'sí' }]);
  });
});

