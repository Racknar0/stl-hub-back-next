import test from 'node:test';
import assert from 'node:assert/strict';
import { removeFillerPhrases as r } from '../src/helpers/fillerPhrases.js';

// Relleno neutro para superar el mínimo de palabras
const ES = 'El personaje sostiene una espada larga con la mano derecha y apoya el pie izquierdo sobre una roca. La capa cae por la espalda hasta el suelo y tiene pliegues anchos y bien marcados en los bordes.';
const EN = 'The character holds a long sword in the right hand and rests the left foot on a rock. The cape falls down the back to the ground and has wide folds that are well marked along the edges.';

test('elimina las frases que solo hablan de coleccionistas o exhibición', () => {
  assert.equal(r(`${ES} Ideal para coleccionistas y fans.`, 'es'), ES);
  assert.equal(r(`${ES} Este modelo es perfecto para exhibir en vitrinas.`, 'es'), ES);
  assert.equal(r(`${EN} It is ideal for collectors and fans.`, 'en'), EN);
});

test('recorta el final de la oración y deja el resto', () => {
  assert.equal(r(`${ES} Tiene una base redonda, lo que la hace ideal para exhibición.`, 'es'), `${ES} Tiene una base redonda.`);
  assert.equal(r(`${EN} It has a round base, making it perfect for display.`, 'en'), `${EN} It has a round base.`);
});

test('no deja palabras colgando al recortar', () => {
  assert.equal(r(`${EN} It has rounded details that make it perfect for collectors.`, 'en'), `${EN} It has rounded details.`);
  assert.equal(r(`${ES} Tiene detalles redondeados que la hacen ideal para coleccionistas.`, 'es'), `${ES} Tiene detalles redondeados.`);
});

test('conserva los usos reales con otras palabras', () => {
  assert.equal(r(`${ES} Es ideal para organizar cables.`, 'es'), `${ES} Es útil para organizar cables.`);
  assert.equal(r(`${EN} The model is ideal for resin printing.`, 'en'), `${EN} The model is suited to resin printing.`);
});

test('no deja oraciones sin verbo principal', () => {
  assert.equal(r(`${ES} Esta figura con base de roca, ideal para fans, está de pie y mira al frente.`, 'es'), `${ES} Esta figura con base de roca está de pie y mira al frente.`);
  assert.match(r(`${EN} The pose, evoking a scene, makes it ideal for collectors.`, 'en'), /makes it suited to collectors\.$/);
});

test('conserva la franquicia si solo se nombra ahí, y los párrafos', () => {
  assert.match(r(`${ES} Ideal para fans de Genshin Impact.`, 'es'), /Genshin Impact/);
  assert.equal(r(`${ES}\n\nIdeal para fans.`, 'es'), ES);
  assert.equal(r(`${ES}\n\nPinta la capa.`, 'es'), `${ES}\n\nPinta la capa.`);
});

test('un texto corto no se queda vacío', () => {
  assert.equal(r('Soporte ideal para coleccionistas.', 'es'), 'Soporte para coleccionistas.');
});

test('no rompe los nombres con abreviaturas', () => {
  assert.equal(r(`${ES} Ideal para coleccionistas de G.I. Joe, figuras de acción o exhibición.`, 'es'), `${ES} Para coleccionistas de G.I. Joe, figuras de acción o exhibición.`);
});
