import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseSkuList } from '../src/domain/sku-list.js';

describe('parseSkuList', () => {
  it('ignora comentários, espaços e repetições', () => {
    const text = '# cabeçalho\n1445257\t# TEXX - BOTA\n  1550000   \n\n1445257\r\n1444319;x\n';
    expect(parseSkuList(text)).toEqual(['1445257', '1550000', '1444319']);
  });

  it('lê a lista dos verdes de dezembro inteira', () => {
    const skus = parseSkuList(readFileSync('data/listas/verdes-2026-12.txt', 'utf8'));
    expect(skus).toHaveLength(1114);
    expect(skus).toContain('1445257'); // BOTA TEXX SUPER TECH 3 PRETA 40
    expect(skus.every((s) => /^\d+$/.test(s))).toBe(true);
  });

  it('lê a lista dos laranjas de dezembro', () => {
    expect(parseSkuList(readFileSync('data/listas/laranjas-2026-12.txt', 'utf8'))).toHaveLength(322);
  });
});
