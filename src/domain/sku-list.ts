/**
 * Lê uma lista de códigos de item (cd_item da Laquila), um por linha.
 * Aceita comentários com "#" (linha inteira ou depois do código), linhas vazias,
 * espaços e tabulações. Devolve os códigos sem repetição, na ordem do arquivo.
 */
export function parseSkuList(text: string): string[] {
  const seen = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const sku = line.split('#')[0]!.trim().split(/[\s;,]+/)[0] ?? '';
    if (sku) seen.add(sku);
  }
  return [...seen];
}
