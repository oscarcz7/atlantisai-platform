import { describe, expect, it } from 'vitest';
import { InboundReplyService } from './inbound-reply.service.js';
import { PlaceholderConversationAgent } from './conversation-agent.js';
import { WhatsAppApiError, WhatsAppClient } from './whatsapp-client.js';

type Row = { from_wa_id: string; message_type: string; body_text: string | null; processed_at: Date | null };

function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: { method: string; headers: Record<string, string>; body: string } }> = [];
  const fn = async (url: string, init: { method: string; headers: Record<string, string>; body: string }) => {
    calls.push({ url, init });
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  return { fn, calls };
}

describe('WhatsAppClient.sendText', () => {
  it('posts a text message with the bearer token and returns the wamid', async () => {
    const { fn, calls } = fakeFetch(200, { messages: [{ id: 'wamid.OUT1' }] });
    const client = new WhatsAppClient('tok-123', fn);

    const id = await client.sendText({ phoneNumberId: '1477735932087005', to: '593978770599', body: 'Hola' });

    expect(id).toBe('wamid.OUT1');
    expect(calls[0]!.url).toMatch(/^https:\/\/graph\.facebook\.com\/v\d+\.\d+\/1477735932087005\/messages$/);
    expect(calls[0]!.init.headers['Authorization']).toBe('Bearer tok-123');
    expect(JSON.parse(calls[0]!.init.body)).toMatchObject({
      messaging_product: 'whatsapp',
      to: '593978770599',
      type: 'text',
      text: { body: 'Hola' },
    });
  });

  it('throws a typed error with Meta code when the API rejects the message', async () => {
    const { fn } = fakeFetch(400, { error: { code: 131047, message: 'Re-engagement message' } });
    const client = new WhatsAppClient('tok', fn);

    await expect(client.sendText({ phoneNumberId: 'p', to: 't', body: 'x' })).rejects.toMatchObject({
      name: 'WhatsAppApiError',
      status: 400,
      code: 131047,
    });
    await expect(client.sendText({ phoneNumberId: 'p', to: 't', body: 'x' })).rejects.toBeInstanceOf(WhatsAppApiError);
  });

  it('fails closed when no access token is configured', async () => {
    const { fn, calls } = fakeFetch(200, {});
    await expect(new WhatsAppClient(undefined, fn).sendText({ phoneNumberId: 'p', to: 't', body: 'x' })).rejects.toThrow(
      'WA_ACCESS_TOKEN',
    );
    expect(calls).toHaveLength(0);
  });
});

/** In-memory stand-in for PrismaService: tenant lookup, RLS-scoped transactions, raw SQL. */
function fakePrisma(row: Row | undefined, phoneNumberId: string | null = '1477735932087005') {
  const executed: Array<{ sql: string; values: unknown[] }> = [];
  const tx = {
    $queryRaw: async () => (row ? [row] : []),
    $executeRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      executed.push({ sql: strings.join('?'), values });
      return 1;
    },
  };
  const prisma = {
    tenant: { findUnique: async () => ({ whatsappPhoneNumberId: phoneNumberId }) },
    withTenant: async (_ctx: unknown, fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
  };
  return { prisma, executed };
}

function sender(result: string | Error = 'wamid.OUT1') {
  const sent: Array<{ phoneNumberId: string; to: string; body: string }> = [];
  return {
    sent,
    impl: {
      sendText: async (m: { phoneNumberId: string; to: string; body: string }) => {
        sent.push(m);
        if (result instanceof Error) throw result;
        return result;
      },
    },
  };
}

const textRow: Row = { from_wa_id: '593978770599', message_type: 'text', body_text: 'Hola', processed_at: null };

describe('InboundReplyService.handle', () => {
  it('replies to the resident on the building number and stores the outbound message', async () => {
    const { prisma, executed } = fakePrisma(textRow);
    const s = sender();
    const service = new InboundReplyService(prisma as never, {} as never, new PlaceholderConversationAgent(), s.impl);

    await service.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });

    expect(s.sent).toHaveLength(1);
    expect(s.sent[0]).toMatchObject({ phoneNumberId: '1477735932087005', to: '593978770599' });
    expect(s.sent[0]!.body).toMatch(/asistente automático/);
    const insert = executed.find((e) => e.sql.includes('OUTBOUND'));
    expect(insert?.values).toContain('wamid.OUT1');
    expect(executed.some((e) => e.sql.includes('processed_at = now()'))).toBe(true);
  });

  it('skips a message that was already answered (retry after crash)', async () => {
    const { prisma, executed } = fakePrisma({ ...textRow, processed_at: new Date() });
    const s = sender();
    const service = new InboundReplyService(prisma as never, {} as never, new PlaceholderConversationAgent(), s.impl);

    await service.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });

    expect(s.sent).toHaveLength(0);
    expect(executed).toHaveLength(0);
  });

  it('answers non-text messages with the text-only notice', async () => {
    const { prisma } = fakePrisma({ ...textRow, message_type: 'image', body_text: null });
    const s = sender();
    const service = new InboundReplyService(prisma as never, {} as never, new PlaceholderConversationAgent(), s.impl);

    await service.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' });

    expect(s.sent[0]!.body).toMatch(/solo puedo leer mensajes de texto/);
  });

  it('propagates a send failure so the job is retried and nothing is marked processed', async () => {
    const { prisma, executed } = fakePrisma(textRow);
    const s = sender(new WhatsAppApiError(400, 131047, 'outside window'));
    const service = new InboundReplyService(prisma as never, {} as never, new PlaceholderConversationAgent(), s.impl);

    await expect(service.handle({ tenantId: 't1', waMessageId: 'wamid.IN1' })).rejects.toThrow('outside window');
    expect(executed).toHaveLength(0);
  });

  it('does nothing when the inbound row is unknown for this tenant', async () => {
    const { prisma } = fakePrisma(undefined);
    const s = sender();
    const service = new InboundReplyService(prisma as never, {} as never, new PlaceholderConversationAgent(), s.impl);

    await service.handle({ tenantId: 't1', waMessageId: 'wamid.NOPE' });

    expect(s.sent).toHaveLength(0);
  });
});
