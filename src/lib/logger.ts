import pino from 'pino';
import { config } from '../config.js';

// Tokens e segredos nunca vão para o log, nem dentro de URLs.
export const logger = pino({
  level: config.LOG_LEVEL,
  redact: {
    paths: ['*.token', '*.access_token', '*.refresh_token', '*.client_secret', 'headers.authorization', '*.headers["x-shopify-access-token"]'],
    censor: '[oculto]',
  },
});

/** Esconde os tokens da Laquila, que vão no caminho da URL. */
export function maskUrl(url: string): string {
  let out = url;
  for (const t of [config.LAQUILA_URL_TOKEN, config.LAQUILA_TOKEN]) if (t) out = out.split(t).join('***');
  return out;
}
