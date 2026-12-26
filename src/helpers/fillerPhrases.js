/**
 * Quita de las descripciones las muletillas «ideal para / perfecto para» (y sus equivalentes en inglés).
 * Si la frase solo dice que gustará a coleccionistas, fans o para exhibir, se elimina; si aporta un uso real
 * (organizar cables, imprimir en resina), se conserva con otras palabras.
 */
import { cleanDescription } from './assetDescription.js'

const MIN_WORDS = 30

const LANG = {
  es: {
    phrase: /\b(ideal(?:es)?|perfect[oa]s?)\s+(para|como)\b/i,
    filler: /colecci|\bfans?\b|fan[áa]tic|aficionad|amante|entusiast|seguidor|admirador|exhib|vitrina|estanter[íi]a|regal|decora|quienes|cualquier|pintor(?:es)?\b|toque|destacar|ambientar|escritorio/i,
    printing: /^\s*(?:la\s+|su\s+|ser\s+)?(?:impres|imprim)/i,
    // Oración principal que sigue a un arranque del tipo «Ideal para fans, este modelo tiene…»
    mainClause: /,\s+((?:est[ae]s?|el|la|los|las|su|sus)\s+.*\b(?:es|son|está|están|tiene|cuenta|presenta|ofrece|captura|combina|incluye|muestra|destaca|se)\b.*)$/i,
    contrast: /,?\s+(?:pero|aunque|si bien)\s/i,
    verb: /\b(?:es|son|está|están|tiene|tienen|cuenta|cuentan|presenta|presentan|ofrece|ofrecen|captura|combina|incluye|incluyen|muestra|muestran|destaca|representa|viene|permite|posee|lleva|mide|aporta|añade)\b/i,
    // Lo que une la muletilla con lo anterior: «, lo que lo hace», «y es», «, siendo»
    link: /(?:,?\s+(?:y|e)\s+(?:también\s+)?(?:es|son|resultan?)(?:\s+una?\s+(?:pieza|modelo|figura|opción|regalo|proyecto|accesorio|complemento|elemento|diseño)s?)?|,?\s+(?:y\s+)?(?:lo\s+)?(?:que\s+)?(?:l[oae]s?\s+)?(?:hac(?:e|en|iéndol[oa]s?)|convirtiéndol[oa]s?\s+en\s+una?\s+\w+|convierten?\s+en\s+una?\s+\w+)(?:\s+(?:una?|que\s+sean?)\s*\w*)?|,?\s+siendo(?:\s+una?\s+\w+)?|,)\s*$/i,
    onlySubject: /^(?:(?:es|son|resultan?)|(?:est[ae]s?|el|la|los|las|su|sus)\s+[^,.;]*?\b(?:es|son|resultan?|l[oa]s?\s+hacen?))(?:\s+(?:una?|unos|unas)\s+(?:\w+\s+){0,2}\w+)?$/i,
    // Verbo principal de la oración: «Su pose la hace ideal para…» no se puede recortar sin dejarla coja
    mainVerb: /(?:^|\s)(?!(?:l[oae]s?|que|y)\s)\S+\s+(?:l[oae]s?\s+)?(?:hacen?|convierten?)(?:\s+[^,]*)?$/i,
    tail: /,\s+((?:es|son|está|están|tiene|tienen|cuenta|cuentan|presenta|presentan|ofrece|ofrecen|captura|combina|incluye|incluyen|muestra|destaca|representa|viene|permite|se)\s.*)$/i,
    extra: /(,\s+(?:con|sin|e incluye|y incluye|incluyendo)\s.*)$/i,
    copula: /\b(?:es|son|resultan?|hacen?|haciéndol[oa]s?|siendo|sean?)\s*$/i,
    words: (adj, prep, printing, filler) => {
      const s = /s$/i.test(adj) ? 'es' : ''
      if (/como/i.test(prep)) return { copula: `útil${s} como`, start: 'Sirve como', comma: `útil${s} como` }
      if (printing) return { copula: `recomendable${s && 's'} para`, start: 'Recomendable para', comma: `recomendable${s && 's'} para` }
      if (filler) return { copula: 'una opción para', start: 'Para', comma: 'para' }
      return { copula: `útil${s} para`, start: 'Sirve para', comma: `útil${s} para` }
    },
  },
  en: {
    phrase: /\b(ideal|perfect)\s+(for|as)\b/i,
    filler: /collect|\bfans?\b|enthusiast|lover|aficionado|admirer|follower|display|showcas|shelf|shelves|gift|decorat|decor\b|those|anyone|any\s|painter|touch|exhibit|desk\b/i,
    printing: /^\s*(?:[\w-]+\s+){0,5}print(?:ing|ers?|s)?\b/i,
    mainClause: /,\s+((?:this|these|the|it|its|they)\s+.*\b(?:is|are|has|have|features?|offers?|captures?|combines?|includes?|shows?|stands?|comes?)\b.*)$/i,
    contrast: /,?\s+(?:but|although|though)\s/i,
    verb: /\b(?:is|are|has|have|features?|presents?|offers?|captures?|combines?|includes?|shows?|stands?|comes?|represents?|allows?|adds?|measures?|wears?|holds?|it's)\b/i,
    link: /(?:,?\s+and\s+(?:it\s+|they\s+)?(?:is|are|it's)(?:\s+also)?(?:\s+an?\s+\w+)?|,?\s+(?:and\s+)?(?:which\s+)?(?:mak(?:es?|ing))\s+(?:it|them|this\s+\w+|the\s+\w+)(?:\s+an?(?:\s+\w+)?)?|,?\s+being(?:\s+an?(?:\s+\w+)?)?|,?\s+and|,)\s*$/i,
    onlySubject: /^(?:it's|(?:it|they|this|these|the|its)\b[^,.;]*?\b(?:is|are|makes?\s+(?:it|them)))(?:\s+also)?(?:\s+(?:an?|the)(?:\s+\w+){0,2})?$/i,
    mainVerb: /(?<!\bwhich|\bthat|\band)\s+makes?\s+(?:it|them|this\s+\w+|the\s+\w+)(?:\s+an?(?:\s+\w+)?)?\s*$/i,
    tail: /,\s+((?:is|are|has|have|features?|offers?|captures?|combines?|includes?|shows?|stands?|comes?|represents?|allows?)\s.*)$/i,
    extra: /(,\s+(?:with|without|featuring|including)\s.*)$/i,
    copula: /(?:\b(?:is|are|be|it's|also|both|being)|\bmak(?:es?|ing)\s+(?:it|them|this\s+\w+|the\s+\w+))\s*$/i,
    words: (adj, prep, printing, filler, after) => {
      if (/as/i.test(prep)) return { copula: 'suitable as', start: 'Works as', comma: 'suitable as' }
      if (/^\s*use\b/i.test(after)) return { copula: 'suitable for', start: 'Suitable for', comma: 'suitable for' }
      if (printing || filler) return { copula: 'suited to', start: 'Suited to', comma: 'suited to' }
      return { copula: 'useful for', start: 'Useful for', comma: 'useful for' }
    },
  },
}

const upper = (s) => s.replace(/^(\W*)(\p{L})/u, (_, a, b) => a + b.toUpperCase())
/** Palabras que no pueden cerrar una oración: al recortar quedarían colgando («con detalles que»). */
const DANGLING = /[\s,;:]+(?:que|lo que|y|e|o|con|de|para|como|and|or|that|which|with|of|for|as|also|también|to)$/i
const finish = (s) => {
  let t = s.replace(/[\s,;:]+$/, '')
  while (DANGLING.test(t)) t = t.replace(DANGLING, '').replace(/[\s,;:]+$/, '')
  return t && !/[.!?]$/.test(t) ? `${t}.` : t
}
const words = (s) => (s.match(/\S+/g) || []).length

/** Reescribe una oración. Con gentle=true nunca elimina contenido, solo cambia la muletilla. */
function rewriteSentence(sentence, L, gentle) {
  let out = sentence
  for (let guard = 0; guard < 6; guard += 1) {
    const m = out.match(L.phrase)
    if (!m) return out
    const before = out.slice(0, m.index)
    const after = out.slice(m.index + m[0].length)
    const head = before.trim()
    const filler = L.filler.test(after) || /como|as/i.test(m[2])
    const printing = L.printing.test(after)
    const alt = L.words(m[1], m[2], printing, filler, after)

    if (!gentle && filler && !printing && !L.contrast.test(after)) {
      if (!head) {
        const main = after.match(L.mainClause)?.[1]
        if (!main) return ''
        out = upper(main)
        continue
      }
      const link = L.mainVerb.test(before) ? null : before.match(L.link)
      // «El modelo es ideal…» sobra entera; «El modelo es ligero y es ideal…» conserva la primera mitad
      const keepsVerb = link && L.verb.test(before.slice(0, link.index))
      if (!keepsVerb && L.onlySubject.test(head)) return ''
      if (link) {
        const left = before.slice(0, link.index)
        const tail = after.match(L.tail)?.[1]
        // Inciso: «Este busto, ideal para fans, está…» → «Este busto está…»
        if (tail) {
          out = `${left}${left.includes(',') ? ',' : ''} ${tail}`
          continue
        }
        if (words(left) >= (keepsVerb ? 3 : 4)) return rewriteSentence(finish(`${left}${after.match(L.extra)?.[1] || ''}`), L, gentle)
      }
    }

    if (!head) out = `${alt.start}${after}`
    else if (L.copula.test(before)) out = `${before}${alt.copula}${after}`
    else if (/,\s*$/.test(before)) out = `${before}${alt.comma}${after}`
    // «una pieza ideal para colgar» → «una pieza para colgar»; el artículo inglés va delante del adjetivo
    else if (/\b(?:an?|the)\s*$/i.test(before)) return sentence
    else out = `${before}${m[2]}${after}`
  }
  return out
}

const ABBREVIATION = /(?:\b(?:Jr|Sr|Dr|Dra|Mr|Mrs|Ms|St|Sta|vs)|\b\p{Lu})\.$|-Oh!$/u

/** Nombres propios de un texto (sin contar la primera palabra de cada oración). */
const names = (s) => s.match(/(?<=[\p{L},]\s)\p{Lu}[\p{L}\d'-]{2,}/gu) || []

/**
 * @param {string} text descripción
 * @param {'es'|'en'} lang idioma
 * @returns {string} texto sin muletillas, con los mismos párrafos
 */
export function removeFillerPhrases(text, lang) {
  const L = LANG[lang]
  const original = cleanDescription(text)
  if (!L.phrase.test(original)) return original
  const run = (gentle) => cleanDescription(original.split('\n\n').map((p) => p.split(/(?<=[.!?])\s+(?=[\p{Lu}¿¡"«\d])/u).map((s, i, all) => {
    // «G.I. Joe» o «Dr. Fate» parten la oración donde no es: ahí solo se cambia la palabra
    const cut = ABBREVIATION.test(s) || ABBREVIATION.test(all[i - 1] || '')
    if (gentle || cut || !L.phrase.test(s)) return rewriteSentence(s, L, gentle || cut)
    const out = rewriteSentence(s, L, false)
    // No perder el nombre de una franquicia que solo aparece en esa oración
    const rest = `${original.replace(s, ' ')} ${out}`
    return names(s).every((n) => rest.includes(n)) ? out : rewriteSentence(s, L, true)
  }).join(' ')).join('\n\n'))
  const strict = run(false)
  return words(strict) >= MIN_WORDS ? strict : run(true)
}
