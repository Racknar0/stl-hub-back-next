import test from 'node:test';
import assert from 'node:assert/strict';
import {
    computeNsfwIndex,
    findNsfwCategoryIds,
    findNsfwTagIds,
    matchesNsfwKeyword,
    whereFromNsfwIndex,
} from '../src/services/nsfwPublishedIndex.service.js';

test('keyword match ignores case and accents like LIKE with utf8mb4_unicode_ci', () => {
    assert.equal(matchesNsfwKeyword('Cráneo de dragón'), true);   // "craneo"
    assert.equal(matchesNsfwKeyword('FIGURA HENTAI'), true);
    assert.equal(matchesNsfwKeyword('stl---pin-up-girl'), true);
    assert.equal(matchesNsfwKeyword('Soporte de mando Pikachu'), false);
    assert.equal(matchesNsfwKeyword(null), false);
    assert.equal(matchesNsfwKeyword(''), false);
});

test('tags match on slug, name or nameEn; categories only on slug', () => {
    const tags = [
        { id: 1, slug: 'calavera', name: 'Cráneo', nameEn: null },
        { id: 2, slug: 'dragon', name: 'Dragón', nameEn: 'Dragon' },
        { id: 3, slug: 'x', name: 'x', nameEn: 'Skull' },
    ];
    assert.deepEqual(findNsfwTagIds(tags), [1, 3]);
    const categories = [
        { id: 10, slug: 'adultos', name: 'irrelevante' },
        { id: 11, slug: 'animales', name: 'adult' },
    ];
    assert.deepEqual(findNsfwCategoryIds(categories), [10]);
});

test('index blocks by title, slug and links, and only up to the newest evaluated id', () => {
    const assets = [
        { id: 5, title: 'STL - OVNI abduciendo vaca', slug: 'stl---ovni-abduciendo-vaca', status: 'PUBLISHED' },
        { id: 7, title: 'Busto sexy', slug: 'stl---busto', status: 'PUBLISHED' },
        { id: 9, title: 'Figura', slug: 'stl---figura-gore', status: 'PUBLISHED' },
        { id: 12, title: 'Dragón', slug: 'stl---dragon', status: 'PUBLISHED' },
    ];
    const index = computeNsfwIndex({ assets, assetIdsWithNsfwLinks: [12, 40] });
    assert.equal(index.maxId, 12);
    // 40 se publicó después de cargar la lista: no se marca, lo evalúa el filtro completo.
    assert.deepEqual(index.blockedIds, [7, 9, 12]);
});

test('drafts older than the newest published asset stay pending for the full filter', () => {
    const index = computeNsfwIndex({
        assets: [
            { id: 3, title: 'Borrador sexy', slug: 'stl---borrador', status: 'DRAFT' },
            { id: 4, title: 'Borrador', slug: 'stl---borrador-2', status: 'DRAFT' },
            { id: 8, title: 'Dragón', slug: 'stl---dragon', status: 'PUBLISHED' },
            { id: 9, title: 'Nuevo', slug: 'stl---nuevo', status: 'DRAFT' },
        ],
        assetIdsWithNsfwLinks: [4],
    });
    assert.deepEqual(index, { maxId: 8, blockedIds: [], pendingIds: [3, 4] });

    const full = { AND: ['filtro completo'] };
    assert.deepEqual(whereFromNsfwIndex(index, full), {
        AND: [{
            OR: [
                { id: { lte: 8, notIn: [3, 4] } },
                { id: { gt: 8 }, ...full },
                { id: { in: [3, 4] }, ...full },
            ],
        }],
    });
});
