import { sql } from './lib/db.js';
import { syncQueue, connection } from './lib/queue.js';
import { LaquilaClient } from './clients/laquila.js';
import * as bling from './clients/bling.js';
import * as shopify from './clients/shopify.js';
import { readFile } from 'node:fs/promises';
import { parseSkuList } from './domain/sku-list.js';

/**
 * Comandos de teste e operação. Uso dentro da VPS:
 *   docker compose run --rm app npm run cli -- <comando> [args]
 * Os comandos de leitura não alteram nada. Os de escrita dizem o que vão criar.
 */
const [cmd, ...args] = process.argv.slice(2);

const TEST_SKU = 'TESTE-LAQUILA-0001';

const commands: Record<string, { help: string; run: () => Promise<unknown> }> = {
  'shopify:loja': { help: 'Confere o acesso à Shopify (leitura)', run: () => shopify.gql(`{ shop { name myshopifyDomain plan { publicDisplayName } } }`) },
  'shopify:locais': { help: 'Lista os locais de estoque para escolher o SHOPIFY_LOCATION_ID (leitura)', run: () => shopify.listLocations() },
  'shopify:webhooks': { help: 'Registra os webhooks de pedido pago e cancelado (escrita)', run: () => shopify.registerWebhooks() },
  'shopify:produto-teste': {
    help: `Cria um produto RASCUNHO de teste (${TEST_SKU}), invisível para clientes (escrita)`,
    run: () =>
      shopify.upsertProduct({
        sku: TEST_SKU, title: 'TESTE integração Laquila (não publicar)', descriptionHtml: '<p>Produto de teste da integração.</p>',
        vendor: 'TESTE', price: 99.9, quantity: 0, status: 'DRAFT',
      }, { isNew: true }),
  },
  'bling:depositos': { help: 'Lista depósitos para escolher o BLING_DEPOSITO_ID (leitura)', run: () => bling.listDeposits() },
  'bling:produto-teste': {
    help: `Cria ou atualiza o produto de teste ${TEST_SKU} no Bling, situação Ativo, sem estoque (escrita)`,
    run: () => bling.upsertProduct({ sku: TEST_SKU, nome: 'TESTE integração Laquila (não vender)', preco: 99.9 }),
  },
  'laquila:saldo': {
    help: 'Mostra 5 itens do saldo (leitura; conta 1 das 3 consultas por hora do 00017)',
    run: async () => (await new LaquilaClient().stock()).slice(0, 5),
  },
  'laquila:preco': {
    help: 'Mostra os 5 primeiros itens de preço (leitura)',
    run: async () => {
      for await (const page of new LaquilaClient().prices(5)) return page;
    },
  },
  'laquila:item': { help: 'Dados cadastrais (00007) de um SKU (leitura)', run: () => new LaquilaClient().item(args[0] ?? '') },
  'laquila:marca': {
    help: 'Primeiros 10 itens de uma marca pelo 00007, ex.: laquila:marca TEXX (leitura)',
    run: async () => {
      for await (const page of new LaquilaClient().items({ ds_marca: args[0] ?? '' }, 10)) return page.map(({ raw, ...i }) => i);
    },
  },
  'laquila:transportadoras': { help: 'Lista códigos de transportadora (00015, leitura)', run: () => new LaquilaClient().carriers() },
  'laquila:limite': { help: 'Limite/saldo financeiro (00004, leitura; 6 por hora)', run: () => new LaquilaClient().credit() },
  'laquila:pedido': { help: 'Status de um pedido na Laquila (00008, leitura)', run: () => new LaquilaClient().order(args[0] ?? '') },
  'produtos:resumo': {
    help: 'Quantos produtos por marca: total, com foto, com saldo e habilitados (leitura)',
    run: () => sql`
      select coalesce(brand, '(sem marca)') as marca, count(*)::int as total,
        count(*) filter (where jsonb_array_length(images) > 0)::int as com_foto,
        count(*) filter (where coalesce(laquila_qty, 0) > 0)::int as com_saldo,
        count(*) filter (where enabled)::int as habilitados
      from products group by 1 order by total desc`,
  },
  'produtos:habilitar': {
    help: 'Habilita para publicar as marcas informadas, ex.: produtos:habilitar TEXX "BOUTIQUE TEXX" HJC (escrita no banco do serviço)',
    run: () => setEnabled(args, true),
  },
  'produtos:desabilitar': {
    help: 'Desabilita as marcas informadas (não apaga nada na Shopify nem no Bling)',
    run: () => setEnabled(args, false),
  },
  'produtos:lista:conferir': {
    help: 'Confere uma lista de códigos, ex.: produtos:lista:conferir data/listas/verdes-2026-12.txt: quantos existem no banco, com foto, com saldo e os que faltam (leitura)',
    run: () => checkList(args[0]),
  },
  'produtos:lista:habilitar': {
    help: 'Habilita SÓ os códigos da(s) lista(s) e desabilita todo o resto, ex.: produtos:lista:habilitar data/listas/verdes-2026-12.txt (escrita no banco do serviço; não apaga nada na Shopify nem no Bling)',
    run: () => enableOnlyLists(args),
  },
  'sync:agora': { help: 'Enfileira stock | price | items | publish', run: () => syncQueue.add(args[0] ?? 'stock', {}) },
};

async function setEnabled(marcas: string[], enabled: boolean) {
  const list = marcas.map((m) => m.trim().toUpperCase()).filter(Boolean);
  if (!list.length) throw new Error('Informe ao menos uma marca, ex.: produtos:habilitar TEXX');
  const rows = await sql<{ brand: string; n: number }[]>`
    update products set enabled = ${enabled}, updated_at = now()
    where upper(brand) = any(${list}) and laquila_active
    returning brand`;
  const porMarca: Record<string, number> = {};
  for (const r of rows) porMarca[r.brand] = (porMarca[r.brand] ?? 0) + 1;
  return { [enabled ? 'habilitados' : 'desabilitados']: rows.length, porMarca };
}

async function readLists(files: string[]): Promise<string[]> {
  if (!files.length) throw new Error('Informe o arquivo da lista, ex.: data/listas/verdes-2026-12.txt');
  const all = new Set<string>();
  for (const f of files) for (const sku of parseSkuList(await readFile(f, 'utf8'))) all.add(sku);
  if (!all.size) throw new Error('A lista está vazia');
  return [...all];
}

async function checkList(file: string | undefined) {
  const skus = await readLists(file ? [file] : []);
  const rows = await sql<{ sku: string; brand: string | null; com_foto: boolean; com_saldo: boolean; ativo: boolean; preco: boolean }[]>`
    select sku, brand, jsonb_array_length(images) > 0 as com_foto, coalesce(laquila_qty, 0) > 0 as com_saldo,
      laquila_active as ativo, price is not null as preco
    from products where sku = any(${skus})`;
  const found = new Set(rows.map((r) => r.sku));
  const porMarca: Record<string, number> = {};
  for (const r of rows) porMarca[r.brand ?? '(sem marca)'] = (porMarca[r.brand ?? '(sem marca)'] ?? 0) + 1;
  const faltando = skus.filter((s) => !found.has(s));
  return {
    naLista: skus.length,
    noBanco: rows.length,
    ativosNaLaquila: rows.filter((r) => r.ativo).length,
    comFoto: rows.filter((r) => r.com_foto).length,
    comSaldo: rows.filter((r) => r.com_saldo).length,
    comPreco: rows.filter((r) => r.preco).length,
    porMarca,
    faltandoNoBanco: faltando.length,
    exemplosFaltando: faltando.slice(0, 20),
  };
}

async function enableOnlyLists(files: string[]) {
  const skus = await readLists(files);
  return sql.begin(async (tx) => {
    const on = await tx<{ sku: string }[]>`
      update products set enabled = true, updated_at = now()
      where sku = any(${skus}) and laquila_active and not enabled returning sku`;
    const off = await tx<{ sku: string }[]>`
      update products set enabled = false, updated_at = now()
      where enabled and not (sku = any(${skus})) returning sku`;
    const [row] = await tx<{ total: number }[]>`select count(*)::int as total from products where enabled`;
    return { naLista: skus.length, habilitadosAgora: on.length, desabilitadosAgora: off.length, totalHabilitados: row?.total ?? 0 };
  });
}

async function main() {
  const c = cmd ? commands[cmd] : undefined;
  if (!c) {
    console.log('Comandos:\n' + Object.entries(commands).map(([k, v]) => `  ${k.padEnd(24)} ${v.help}`).join('\n'));
    return;
  }
  console.log(JSON.stringify(await c.run(), null, 2));
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await sql.end();
    connection.disconnect();
  });
