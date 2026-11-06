import type { Notifier } from "../contracts.js";
import type { Clock } from "../detect/types.js";
import { RelayClient } from "./relay.js";
import { Smtp2goClient } from "./smtp2go.js";

export interface NotifierConfig {
  relayUrl: string;
  relayApiKey: string | undefined;
  agentName: string;
  smtp2goApiKey: string | undefined;
  emailEnabled: boolean;
  emailFrom: string | undefined;
  emailTo: string | undefined;
}

export function buildNotifier(cfg: NotifierConfig, clock: Clock): Notifier {
  const relay = new RelayClient({ url: cfg.relayUrl, apiKey: cfg.relayApiKey, agentName: cfg.agentName, clock });
  const mail = new Smtp2goClient({ apiKey: cfg.smtp2goApiKey, from: cfg.emailFrom, to: cfg.emailTo });
  return {
    call: (reason, urgent) => relay.call(reason, urgent),
    message: (text) => relay.message(text),
    email: (subject, body) => (cfg.emailEnabled ? mail.send(subject, body) : Promise.reject(new Error("email is off (VIGIA_EMAIL_ENABLED=false)"))),
  };
}
