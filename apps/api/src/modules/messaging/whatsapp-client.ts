/** Graph API version used for outbound calls (docs/integrations/whatsapp.md). */
export const WA_GRAPH_VERSION = process.env['WA_GRAPH_VERSION'] ?? 'v27.0';

export const WHATSAPP_SENDER = Symbol('WHATSAPP_SENDER');

export interface WhatsAppTextMessage {
  /** Business phone number id of the building (tenants.whatsapp_phone_number_id). */
  phoneNumberId: string;
  /** Recipient wa_id (digits only, as Meta sends it). */
  to: string;
  body: string;
}

export interface WhatsAppSender {
  /** Returns Meta's message id (wamid) for the outbound message. */
  sendText(message: WhatsAppTextMessage): Promise<string>;
}

export class WhatsAppApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'WhatsAppApiError';
  }
}

type FetchLike = (input: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Cloud API client for text messages. Free-form text is only accepted inside the 24-hour
 * customer-service window that opens when the resident writes to the building's number.
 */
export class WhatsAppClient implements WhatsAppSender {
  constructor(
    private readonly accessToken: string | undefined,
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
  ) {}

  async sendText({ phoneNumberId, to, body }: WhatsAppTextMessage): Promise<string> {
    if (!this.accessToken) throw new Error('WA_ACCESS_TOKEN no configurado');
    const res = await this.fetchImpl(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.accessToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'text',
        text: { body, preview_url: false },
      }),
    });
    const json = (await res.json().catch(() => ({}))) as {
      messages?: Array<{ id?: string }>;
      error?: { code?: number; message?: string };
    };
    const id = json.messages?.[0]?.id;
    if (!res.ok || !id) {
      throw new WhatsAppApiError(res.status, json.error?.code, json.error?.message ?? `HTTP ${res.status}`);
    }
    return id;
  }
}
