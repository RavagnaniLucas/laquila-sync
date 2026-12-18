import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { request } from 'undici';
import { config } from '../config.js';
import { sql } from '../lib/db.js';
import { logger } from '../lib/logger.js';
import { HttpError } from '../lib/rate-limit.js';

/**
 * Login da Shopify por autorização (authorization code grant), para app de outra
 * organização (ex.: app da agência instalado na loja por link de instalação).
 * - Token de acesso expira (expiring=1, obrigatório para apps criados a partir de 01/12/2026):
 *   dura cerca de 1 h; o refresh token dura 90 dias e muda a cada renovação.
 * - O par de tokens fica no banco (oauth_tokens, provider 'shopify'). A renovação roda com
 *   trava no Postgres para o app e o worker não gastarem o mesmo refresh token.
 * Docs: shopify.dev/docs/apps/build/authentication-authorization/authenticate-standalone-apps
 */

export const SHOPIFY_SCOPES = [
  'read_products',
  'write_products',
  'read_inventory',
  'write_inventory',
  'read_locations',
  'read_orders',
  'write_orders',
  'read_merchant_managed_fulfillment_orders',
  'write_merchant_managed_fulfillment_orders',
];

const PROVIDER = 'shopify';
const pendingStates = new Map<string, number>();

export function normalizeShop(shop: string | undefined): string {
  if (!shop) return '';
  return shop.endsWith('.myshopify.com') ? shop : `${shop}.myshopify.com`;
}

export function isValidShopDomain(shop: string): boolean {
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(shop);
}

export function shopifyRedirectUri(): string {
  return `${config.PUBLIC_URL}/shopify/callback`;
}

/**
 * Confere a assinatura (hmac) que a Shopify coloca nos links de instalação e de retorno.
 * Regra: tira `hmac`, ordena os parâmetros, junta como k=v&k=v e compara o HMAC-SHA256 (hex).
 */
export function verifyQueryHmac(query: Record<string, unknown>, secret = config.SHOPIFY_CLIENT_SECRET): boolean {
  const hmac = typeof query.hmac === 'string' ? query.hmac : '';
  if (!hmac || !secret) return false;
  const message = Object.keys(query)
    .filter((k) => k !== 'hmac' && k !== 'signature')
    .sort()
    .map((k) => `${k}=${Array.isArray(query[k]) ? (query[k] as unknown[]).join(',') : String(query[k])}`)
    .join('&');
  const digest = Buffer.from(createHmac('sha256', secret).update(message).digest('hex'));
  const given = Buffer.from(hmac);
  return given.length === digest.length && timingSafeEqual(given, digest);
}

export function shopifyAuthorizeUrl(shop = normalizeShop(config.SHOPIFY_SHOP)): string {
  if (!config.SHOPIFY_CLIENT_ID) throw new Error('Defina SHOPIFY_CLIENT_ID no .env');
  if (!isValidShopDomain(shop)) throw new Error('Defina SHOPIFY_SHOP no .env (ex.: minhaloja.myshopify.com)');
  const state = randomBytes(16).toString('hex');
  pendingStates.set(state, Date.now());
  const qs = new URLSearchParams({
    client_id: config.SHOPIFY_CLIENT_ID,
    scope: SHOPIFY_SCOPES.join(','),
    redirect_uri: shopifyRedirectUri(),
    state,
  });
  return `https://${shop}/admin/oauth/authorize?${qs}`;
}

export function consumeShopifyState(state: string): boolean {
  const at = pendingStates.get(state);
  pendingStates.delete(state);
  return !!at && Date.now() - at < 15 * 60_000;
}

/** Escopos que faltam no que a loja aprovou. write_x já inclui read_x. */
export function missingScopes(granted: string | undefined): string[] {
  const set = new Set((granted ?? '').split(',').map((s) => s.trim()).filter(Boolean));
  return SHOPIFY_SCOPES.filter((s) => !set.has(s) && !(s.startsWith('read_') && set.has(s.replace(/^read_/, 'write_'))));
}

interface TokenResponse {
  access_token?: string;
  expires_in?: number;
  refresh_token?: string;
  refresh_token_expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

async function tokenRequest(shop: string, form: Record<string, string>): Promise<TokenResponse> {
  const res = await request(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams({
      client_id: config.SHOPIFY_CLIENT_ID ?? '',
      client_secret: config.SHOPIFY_CLIENT_SECRET ?? '',
      ...form,
    }).toString(),
  });
  const json = (await res.body.json().catch(() => ({}))) as TokenResponse;
  if (res.statusCode >= 400 || !json.access_token) {
    throw new HttpError(
      `Shopify token falhou (HTTP ${res.statusCode}) ${json.error ?? ''} ${json.error_description ?? ''}. Se persistir, conecte de novo em /shopify/conectar`,
      res.statusCode,
      json.error,
    );
  }
  return json;
}

async function saveTokens(json: TokenResponse, db: typeof sql = sql): Promise<void> {
  const expiresAt = new Date(Date.now() + (json.expires_in ?? 3600) * 1000);
  await db`
    insert into oauth_tokens (provider, access_token, refresh_token, expires_at)
    values (${PROVIDER}, ${json.access_token!}, ${json.refresh_token ?? null}, ${expiresAt})
    on conflict (provider) do update set access_token = excluded.access_token,
      refresh_token = coalesce(excluded.refresh_token, oauth_tokens.refresh_token),
      expires_at = excluded.expires_at, updated_at = now()`;
}

/** Troca o código do retorno pelo par de tokens (expiring=1) e grava no banco. */
export async function exchangeShopifyCode(shop: string, code: string): Promise<{ missing: string[] }> {
  const json = await tokenRequest(shop, { code, expiring: '1' });
  const missing = missingScopes(json.scope);
  await saveTokens(json);
  logger.info({ shop, scope: json.scope, missing }, 'Shopify conectada');
  return { missing };
}

type Row = { access_token: string; refresh_token: string | null; expires_at: Date };

/** Token válido para a Admin API; renova sozinho perto de vencer. */
export async function storedAccessToken(shop: string): Promise<string> {
  const [row] = await sql<Row[]>`select access_token, refresh_token, expires_at from oauth_tokens where provider = ${PROVIDER}`;
  if (!row) throw new Error(`Shopify ainda não conectada. Abra ${config.PUBLIC_URL}/shopify/conectar?chave=SEU_ADMIN_TOKEN`);
  if (row.expires_at.getTime() - Date.now() > 5 * 60_000) return row.access_token;
  return refreshStoredToken(shop);
}

/** Força a renovação (usado quando a Shopify responde 401). */
export async function expireStoredToken(): Promise<void> {
  await sql`update oauth_tokens set expires_at = now() where provider = ${PROVIDER}`;
}

async function refreshStoredToken(shop: string): Promise<string> {
  return sql.begin(async (tx: any) => {
    // Só um processo renova por vez; o outro espera e usa o par novo.
    await tx`select pg_advisory_xact_lock(hashtext('oauth_tokens:shopify'))`;
    const [row] = (await tx`select access_token, refresh_token, expires_at from oauth_tokens where provider = ${PROVIDER}`) as Row[];
    if (!row) throw new Error('Shopify ainda não conectada');
    if (row.expires_at.getTime() - Date.now() > 5 * 60_000) return row.access_token;
    if (!row.refresh_token) throw new Error(`Shopify sem refresh token: conecte de novo em ${config.PUBLIC_URL}/shopify/conectar`);
    const json = await tokenRequest(shop, { grant_type: 'refresh_token', refresh_token: row.refresh_token });
    await saveTokens(json, tx);
    return json.access_token!;
  }) as Promise<string>;
}
