import test from 'node:test';
import assert from 'node:assert/strict';
import { removeUnverifiedClaims } from '../src/helpers/unverifiedClaims.js';

const r = (text, lang, title) => removeUnverifiedClaims(text, lang, title).text;
const ES = 'El personaje sostiene una espada larga con la mano derecha y apoya el pie izquierdo sobre una roca. La capa cae por la espalda hasta el suelo y tiene pliegues anchos y bien marcados en los bordes.';
const EN = 'The character holds a long sword in the right hand and rests the left foot on a rock. The cape falls down the back to the ground and has wide folds that are well marked along the edges.';

test('quita el número de piezas y los soportes incluidos', () => {
  assert.equal(r(`${ES} El modelo es de una sola pieza, lo que facilita la impresión.`, 'es'), ES);
  assert.equal(r(`${ES} El archivo consta de múltiples piezas para facilitar el pintado.`, 'es'), ES);
  assert.equal(r(`${ES} Mide poco y se imprime rápido, y viene pre-soportado para facilitar el proceso.`, 'es'), `${ES} Mide poco y se imprime rápido.`);
  assert.equal(r(`${EN} The model comes pre-supported.`, 'en'), EN);
});

test('quita el material inventado y conserva el resto de la oración', () => {
  assert.equal(r(`${ES} Fabricado con materiales duraderos, su diseño encaja en cualquier mesa.`, 'es'), `${ES} Su diseño encaja en cualquier mesa.`);
  assert.equal(r(`${EN} Made from durable materials, this holder fits most phones.`, 'en'), `${EN} This holder fits most phones.`);
});

test('respeta los consejos, el título y los articulados', () => {
  for (const s of ['Se recomienda imprimir en materiales duraderos como PETG.', 'La figura mide 75 mm de alto.']) {
    assert.equal(r(`${ES} ${s}`, 'es'), `${ES} ${s}`);
  }
  const pre = `${ES} El modelo viene pre-soportado.`;
  assert.equal(r(pre, 'es', 'Guerrero pre-soportado'), pre);
  const flexi = `${ES} Es un modelo articulado que se imprime sin soportes.`;
  assert.equal(r(flexi, 'es'), flexi);
  const onePiece = `${EN} This articulated dragon is printed in a single piece.`;
  assert.equal(r(onePiece, 'en'), onePiece);
  const puzzle = `${ES} El rompecabezas consta de varias piezas.`;
  assert.equal(r(puzzle, 'es'), puzzle);
});

test('no quita lo que describe la figura', () => {
  const s = `${ES} Incluye varias piezas de armadura con textura de escamas y un casco abierto.`;
  assert.equal(r(s, 'es'), s);
});

test('quita los comentarios de la IA sobre la foto', () => {
  assert.equal(r(`${ES} La baja resolución de la imagen adjunta no permite determinar si es de una pieza.`, 'es'), ES);
  assert.equal(r(`${EN} The low resolution of the attached image does not allow determining the parts.`, 'en'), EN);
});
