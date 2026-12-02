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

export interface WhatsAppImageMessage {
  phoneNumberId: string;
  to: string;
  /** Media id returned by uploadImage. */
  mediaId: string;
  caption?: string;
}

export interface WhatsAppSender {
  /** Returns Meta's message id (wamid) for the outbound message. */
  sendText(message: WhatsAppTextMessage): Promise<string>;
  /** Uploads a PNG and returns its media id (valid for sending, not for storage). */
  uploadImage(phoneNumberId: string, png: Buffer): Promise<string>;
  sendImage(message: WhatsAppImageMessage): Promise<string>;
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

type FetchLike = (
  input: string,
  init: { method: string; headers: Record<string, string>; body: string | FormData },
) => Promise<{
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
    return this.postMessage(phoneNumberId, {
      messaging_product: 'whatsapp',
      to,
      type: 'text',
      text: { body, preview_url: false },
    });
  }

  async uploadImage(phoneNumberId: string, png: Buffer): Promise<string> {
    const token = this.requireToken();
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', 'image/png');
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'pase-qr.png');
    const res = await this.fetchImpl(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneNumberId}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    const json = (await res.json().catch(() => ({}))) as { id?: string; error?: { code?: number; message?: string } };
    if (!res.ok || !json.id) {
      throw new WhatsAppApiError(res.status, json.error?.code, json.error?.message ?? `HTTP ${res.status}`);
    }
    return json.id;
  }

  async sendImage({ phoneNumberId, to, mediaId, caption }: WhatsAppImageMessage): Promise<string> {
    return this.postMessage(phoneNumberId, {
      messaging_product: 'whatsapp',
      to,
      type: 'image',
      image: { id: mediaId, ...(caption ? { caption } : {}) },
    });
  }

  private requireToken(): string {
    if (!this.accessToken) throw new Error('WA_ACCESS_TOKEN no configurado');
    return this.accessToken;
  }

  private async postMessage(phoneNumberId: string, payload: Record<string, unknown>): Promise<string> {
    const token = this.requireToken();
    const res = await this.fetchImpl(`https://graph.facebook.com/${WA_GRAPH_VERSION}/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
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
