import { en, type Messages } from "./en.js";
import { es } from "./es.js";

export type Language = "en" | "es";
export type { Messages };

const DICTIONARIES: Record<Language, Messages> = { en, es };

/** `LANGUAGE` may be a gettext list such as `es_ES:es:en`: the first entry decides. */
export function parseLanguage(raw: string | undefined): Language {
  const first = (raw ?? "").split(":")[0]?.trim().toLowerCase().slice(0, 2);
  return first === "es" ? "es" : "en";
}

let current: Language = parseLanguage(process.env.LANGUAGE);

export function language(): Language {
  return current;
}

/** For tests; the process otherwise keeps the language it started with. */
export function setLanguage(lang: Language): void {
  current = lang;
}

/** The active dictionary. Read it at the moment of use, never cache it in a module constant. */
export function m(): Messages {
  return DICTIONARIES[current];
}
