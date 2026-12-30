import test from 'node:test';
import assert from 'node:assert/strict';
import { compareDownloads, semanticSearchLimit, textSearchMatches } from '../src/utils/searchOrder.js';

const where = {
    status: 'PUBLISHED',
    AND: [{ id: { notIn: [77] } }, { categories: { some: { slug: 'anime' } } }, { tags: { some: { slug: 'stl' } } }],
    dailyFreebies: { some: { date: '2026-12-29' } },
};
const conditions = ['title', 'tags', 'categories', 'description'].map(key => ({ [key]: { contains: 'dragon' } }));
const select = { id: true, downloads: true };
const orderBy = [{ downloads: 'desc' }, { id: 'desc' }];

test('Texto por descargas ordena juntos los cuatro campos sin perder filtros y respeta el límite', async () => {
    const calls = [];
    const rows = [{ id: 7 }, { id: 6 }, { id: 3 }];
    const asset = { async findMany(args) { calls.push(args); return rows; } };
    const result = await textSearchMatches(asset, { where, conditions, byDownloads: true, orderBy, take: 3, select });
    assert.deepEqual(calls, [{
        where: { ...where, AND: [...where.AND, { OR: conditions }] }, orderBy, take: 3, select,
    }]);
    assert.deepEqual(result, { combined: rows, total: 3 });
});

test('Sin ordenar, el texto conserva la prioridad de grupos y elimina duplicados', async () => {
    const groups = [[9, 1], [1, 8], [8, 4], [9, 6]];
    const asset = {
        async count(args) {
            assert.deepEqual(args.where, { ...where, AND: [...where.AND, { OR: conditions }] });
            return 5;
        },
        async findMany(args) {
            const group = conditions.indexOf(args.where.AND.at(-1));
            assert.deepEqual(args.where.AND.slice(0, -1), where.AND);
            return groups[group].map(id => ({ id }));
        },
    };
    const result = await textSearchMatches(asset, {
        where, conditions, byDownloads: false, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 1000, select,
    });
    assert.equal(result.total, 5);
    assert.deepEqual(result.combined.map(row => row.id), [9, 1, 8, 4, 6]);
});

test('IA usa los mismos candidatos en todas las páginas al ordenar, con desempate por ID', () => {
    const matches = Array.from({ length: 500 }, (_, index) => ({ id: index + 1, downloads: Math.floor(index / 3) }));
    const paged = [];
    for (let page = 0; page <= 10; page++) {
        const limit = semanticSearchLimit(page, 48, 1500, true);
        const sorted = matches.slice(0, limit).sort(compareDownloads);
        paged.push(...sorted.slice(page * 48, (page + 1) * 48));
    }
    assert.deepEqual(paged.map(row => row.id), matches.map(row => row.id).reverse());
    assert.equal(semanticSearchLimit(0, 48, 1500, false), 200);
    assert.equal(semanticSearchLimit(1, 48, 1500, false), 288);
    assert.equal(semanticSearchLimit(11, 48, 1500, false), 1500);
});
