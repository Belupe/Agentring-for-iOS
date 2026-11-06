type FetchFn = typeof fetch;

const ENDPOINT = "https://api.smtp2go.com/v3/email/send";
const TIMEOUT_MS = 15_000;

export interface EmailOptions {
  apiKey: string | undefined;
  from: string | undefined;
  to: string | undefined;
  fetchFn?: FetchFn;
}

/** Errors carry only status and error code: the key must never reach a log line. */
export class Smtp2goClient {
  constructor(private readonly opts: EmailOptions) {}

  async send(subject: string, body: string): Promise<void> {
    const { apiKey, from, to, fetchFn = fetch } = this.opts;
    if (!apiKey) throw new Error("SMTP2GO key is not configured");
    if (!from || !to) throw new Error("email is off: set VIGIA_EMAIL_FROM and VIGIA_EMAIL_TO");
    const res = await fetchFn(ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-smtp2go-api-key": apiKey },
      body: JSON.stringify({ sender: from, to: [to], subject, text_body: body }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => ({}))) as { data?: { succeeded?: number; failed?: number; error_code?: string } };
    // SMTP2GO can answer 200 with the email rejected inside.
    if (!res.ok || (json.data?.succeeded ?? 0) < 1) {
      throw new Error(`SMTP2GO rejected the email: ${res.status} ${json.data?.error_code ?? ""}`.trim());
    }
  }
}
