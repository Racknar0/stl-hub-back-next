import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DESCRIPTION_PROMPT, cleanDescription, dropBannedSentences, findDescriptionIssues, polishDescriptionPair,
} from '../src/helpers/assetDescription.js';

test('detecta dudas y muletillas en los dos idiomas', () => {
  for (const t of [
    'El modelo parece ser de una sola pieza.', 'Aparenta tener varias partes.', 'Probablemente de resina.',
    'Es ideal para coleccionistas.', 'Perfecta para exhibir.', 'Tiene un alto nivel de detalle.',
    'It appears to be a single piece.', 'Likely printed in resin.', 'Ideal for fans.', 'Optimized for 3D printing.',
  ]) assert.ok(findDescriptionIssues(t).length, t);
});

test('no bloquea comparaciones ni personajes', () => {
  for (const t of [
    'En un solo tono parece un trofeo musical.', 'Luffy, de One Piece, sonríe.', 'It looks like a music trophy.',
    'Quedan idealizados sus rasgos.', 'El consejo es imprimirla de pie.',
  ]) assert.deepEqual(findDescriptionIssues(t), [], t);
});

test('los ejemplos del prompt cumplen sus propias reglas', () => {
  const examples = DESCRIPTION_PROMPT.split('EJEMPLOS DE DESCRIPCION:\n')[1].split('\n').map((l) => JSON.parse(l));
  assert.equal(examples.length, 3);
  for (const e of examples) {
    for (const t of [e.es, e.en]) {
      assert.deepEqual(findDescriptionIssues(t), []);
      assert.equal(t.split('\n\n').length, 2);
    }
  }
});

test('conserva los párrafos y limpia espacios', () => {
  assert.equal(cleanDescription('  Uno  dos.\r\n\r\n tres\ncuatro. \n'), 'Uno dos.\n\ntres cuatro.');
});

test('quita solo la oración con la frase prohibida', () => {
  assert.equal(dropBannedSentences('Goku vuela. Ideal para fans.\n\nImprime la nube aparte.'), 'Goku vuela.\n\nImprime la nube aparte.');
});

test('no llama a la IA si el texto ya está bien', async () => {
  const pair = { es: 'Goku vuela.', en: 'Goku flies.' };
  assert.deepEqual(await polishDescriptionPair(pair, () => assert.fail('no debía llamarse')), pair);
});

test('corrige una vez y elimina lo que siga mal', async () => {
  let calls = 0;
  const out = await polishDescriptionPair(
    { es: 'Goku vuela. Parece ser grande.', en: 'Goku flies.' },
    async () => { calls += 1; return { es: 'Goku vuela. Ideal para fans.', en: 'Goku flies.' }; },
  );
  assert.equal(calls, 1);
  assert.deepEqual(out, { es: 'Goku vuela.', en: 'Goku flies.' });
});

test('si la corrección falla o todo es relleno, no deja la ficha vacía', async () => {
  const fail = async () => { throw new Error('429'); };
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(await polishDescriptionPair({ es: 'Goku vuela. Ideal para fans.', en: 'Ideal for fans.' }, fail), { es: 'Goku vuela.', en: 'Ideal for fans.' });
  } finally { console.warn = warn; }
});
