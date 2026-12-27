/**
 * Quita de las descripciones datos que nadie comprobó: de qué está «fabricado» el producto, licencias,
 * si va en una o varias piezas y si trae soportes. Medidas y escalas no se tocan: suelen venir del título o de la foto.
 */
import { cleanDescription } from './assetDescription.js'

const MIN_WORDS = 25

// Posición de cada patrón en `claims` (la misma en los dos idiomas)
const [ONE_PIECE, MANY_PARTS, SEPARATE_PARTS, NO_SUPPORTS] = [3, 4, 5, 7]

const LANG = {
  es: {
    claims: [
      // Material de un producto terminado (lo que se vende es un archivo)
      /\b(?:fabricad|elaborad|construid|confeccionad|hech|realizad|cread)[oa]s?\s+(?:completamente\s+)?(?:en|con|de|a partir de)\s+(?:una?\s+)?(?:materiales?|metal|acero|aluminio|cer[aá]mica|madera|cuero|vidrio|pl[aá]stico|resina|pol[ií]mero|pla)\b(?!\s+(?:o|u)\s+(?:pla|petg|resina|abs))/i,
      /\bmateriales?\s+(?:duraderos?|segur[oa]s?\s+para|de\s+(?:alta|primera|gran)\s+calidad|premium|resistentes?\s+y\s+duraderos?)\b/i,
      /\b(?:con\s+)?licencia\s+oficial\b|\boficialmente\s+licenciad[oa]s?\b/i,
      // Piezas
      /\b(?:una\s+(?:sola|[uú]nica)\s+(?:pieza|parte)|(?:(?:como|en)\s+(?:una\s+)?|(?:modelo|diseño|archivo|figura)\s+de\s+)pieza\s+[uú]nica|un\s+solo\s+(?:cuerpo|bloque))\b/i,
      /\b(?:m[uú]ltiples|varias|diversas)\s+(?:piezas|partes)\b(?!\s+(?:articulad|m[oó]vil|del\s+cuerpo))/i,
      /\b(?:piezas|partes)\s+(?:separadas|individuales|independientes)\b/i,
      // Soportes incluidos
      /\bpre-?\s?soportad[oa]s?\b|\bsoportes\s+(?:ya\s+)?(?:incluidos|pre-?\s?configurados|preconfigurados|integrados)\b|\bincluye\s+soportes\b/i,
      // Sin soportes (solo se quita si no es articulado)
      /\b(?:sin\s+(?:necesidad\s+de\s+|requerir\s+)?(?:usar\s+)?soportes|no\s+(?:requiere|necesita)n?\s+(?:de\s+)?soportes)\b/i,
    ],
    // La IA hablando de la foto que recibió
    leak: /\bim[aá]gen(?:es)?\s+(?:adjuntas?|proporcionadas?|suministradas?)\b|\bno\s+(?:permiten?|es\s+posible|se\s+puede)\s+(?:determinar|confirmar|verificar)\b/i,
    articulated: /articulad|flexi|print[- ]in[- ]place|m[oó]vil/i,
    onePiece: /\s+(?:de|en|como)\s+(?:una\s+(?:sola|[uú]nica)\s+pieza|(?:una\s+)?pieza\s+[uú]nica)\b/gi,
    // La oración solo habla del archivo, así que se puede quitar entera
    aboutFile: /^(?:(?:el|la|los|las|este|esta|estos|estas|su|cada|ambos)\s+(?:\S+\s+){0,5}?)?(?:tambi[eé]n\s+)?(?:se\s+(?:entrega|presenta|divide|compone|imprime|suministra|ofrece|proporciona|estructura)n?|es|son|est[aá]n?|viene[n]?|consta[n]?|consiste[n]?|incluye[n]?|cuenta[n]?|contiene[n]?|ha\s+sido|han\s+sido|fabricad[oa]s?|elaborad[oa]s?|hech[oa]s?|construid[oa]s?|diseñad[oa]s?|dividid[oa]s?|sugiere[n]?|percibe[n]?|se\s+perciben?|aparece[n]?|puede[n]?\s+(?:requerir|constar|necesitar|imprimirse)|requiere[n]?|al\s+ser|gracias\s+a)\b/i,
    descriptive: /\b(?:pose|rostro|cara|armadura|capa|traje|espada|alas|cabello|expresi[oó]n|sosteniendo|sostiene|sentad|de\s+pie|color(?:es)?|textura|m[uú]scul|base\s+(?:con|tem|dec|roc)|casco|arma|nariz|cabeza|captur|luz|sombra)/i,
    advice: /recom[ie]+nd|aconsej|sugerimos|imprim(?:ir|e|irl[oa]s?)\s+(?:\S+\s+){0,3}(?:en|con)\s/i,
    leadClaim: /^(?:fabricad|elaborad|construid|confeccionad|hech|realizad|cread)[oa]s?\b/i,
    restHasVerb: /^(?:est[ae]s?|el|la|los|las|su|sus|es|son|est[aá]n?|cada|ofrece|cuenta|tiene|presenta|incluye|destaca|permite|garantiza|resulta|se)\b/i,
    follow: /^(?:lo\s+que|lo\s+cual|facilit|permit|simplific|garantiz|asegur|ofrec|minimiz|elimin|reduc|evit|haciendo|logrando|para\s|ideal|adem[aá]s\s+de|optimiz|agiliz|y\s+(?:facilit|permit|garantiz|asegur|simplific))/i,
    clauseStart: /^(?:con|sin|en|para|y\s+(?:viene|est[aá]|se|es|consta|incluye|no)|ya\s+que|dado\s+que|debido|al\s|gracias|estructurad|dividid|diseñad|optimizad|presentad|separad|compuest|fabricad|elaborad|hech|construid|segmentad|pre-?\s?soportad|siendo|viniendo|incluyendo|consta|lo\s+que|permit|facilit|ofrec|aunque|pudiendo|entregad|preparad|list[oa]|garantizando|asegurando|haciendo)/i,
  },
  en: {
    claims: [
      /\b(?:made|crafted|manufactured|constructed|built|fabricated)\s+(?:entirely\s+)?(?:from|of|with|out\s+of|in)\s+(?:an?\s+)?(?:[\w-]+\s+){0,2}(?:materials?|metal|steel|aluminum|ceramic|wood|leather|glass|plastic|resin|polymer|pla)\b(?!\s+or\s+(?:pla|petg|resin|abs))/i,
      /\b(?:durable|food-safe|premium|high-quality|long-lasting)\s+materials?\b/i,
      /\bofficial(?:ly)?\s+licen[sc](?:ed|e)\b/i,
      /\b(?:(?:a|one)\s+(?:single|solid)(?:\s+solid)?\s+(?:piece|part|body)|single-piece|one-piece|one\s+piece(?=\s+(?:design|model|print|construction)))\b/,
      /\b(?:multiple|several|various)\s+(?:[\w-]+\s+)?(?:pieces|parts|components)\b(?!\s+(?:of\s+the\s+body|that\s+move))|\bmulti-?part\b/i,
      /\b(?:separate|individual|separated)\s+(?:pieces|parts|components)\b/i,
      /\bpre-?\s?supported\b|\bsupports?\s+(?:are\s+)?(?:already\s+)?included\b|\bpre-?\s?configured\s+supports\b|\bincludes?\s+supports\b/i,
      /\b(?:without\s+(?:the\s+need\s+for\s+|needing\s+|requiring\s+)?(?:any\s+|additional\s+|complex\s+)*supports?|(?:does\s+not|doesn't|do\s+not|no)\s+(?:need(?:\s+for)?|require)\s+(?:any\s+|additional\s+|complex\s+)*supports?|support-free|no\s+supports?\s+(?:needed|required))\b/i,
    ],
    leak: /\b(?:attached|provided|supplied)\s+(?:image|photo|picture)s?\b|\b(?:cannot|can't|not\s+possible\s+to|does\s+not\s+allow|doesn't\s+allow)\s+(?:\S+\s+){0,2}(?:be\s+)?(?:determin|confirm|verif)/i,
    articulated: /articulat|flexi|print[- ]in[- ]place|jointed|moving/i,
    onePiece: /\s+(?:as|in|of)\s+(?:a|one)\s+single\s+(?:piece|part)\b|\s+single-piece(?=\s)/gi,
    aboutFile: /^(?:(?:the|this|these|its|it|they|each|both|all)\s+(?:\S+\s+){0,5}?)?(?:also\s+)?(?:is|are|it's|comes?|consists?|includes?|features?|contains?|has|have|made|crafted|manufactured|constructed|built|designed|divided|delivered|provided|suggests?|appears?|may\s+(?:require|need|consist)|requires?|being|thanks)\b/i,
    descriptive: /\b(?:pose|face|facial|armou?r|cape|suit|sword|wings|hair|expression|holding|holds|sitting|seated|standing|colou?rs?|textures?|muscul|base\s+(?:with|that)|helmet|weapon|nose|head|captur|light|lampshade)/i,
    advice: /recommend|suggest(?:ed)?\s+to\s+print|advis|print(?:ing)?\s+(?:\S+\s+){0,3}(?:in|with)\s/i,
    leadClaim: /^(?:made|crafted|manufactured|constructed|built|fabricated)\b/i,
    restHasVerb: /^(?:this|these|the|it|it's|its|they|each)\b/i,
    follow: /^(?:which|making|facilitat|allow|simplif|ensur|guarante|offer|minimi[sz]|eliminat|reduc|avoid|to\s|ideal|suited|useful|optimi[sz]|streamlin|providing|and\s+(?:facilitat|allow|ensur|simplif|eliminat))/i,
    clauseStart: /^(?:with|without|in|for|to|and\s+(?:comes?|is|it|requires?|does|consists?|includes?)|as\s|since|because|due|thanks|structured|divided|designed|optimi[sz]ed|presented|separated|composed|made|crafted|manufactured|built|constructed|segmented|pre-?\s?supported|being|coming|including|consist|which|allow|facilitat|offer|making|although|though|requiring|eliminat|provided|delivered|ready|ensuring|guaranteeing)/i,
  },
}

const wordCount = (s) => (s.match(/\S+/g) || []).length
const names = (s) => s.match(/(?<=[\p{L},]\s)\p{Lu}[\p{L}\d'-]{2,}/gu) || []
const NOT_NAMES = /^(?:PLA|FDM|PETG|ABS|STL|SLA|TPU|DLP|Print|Place|LED)$/

const upper = (s) => s.replace(/^(\W*)(\p{L})/u, (_, a, b) => a + b.toUpperCase())

function cleanSentence(sentence, index, claims, L) {
  if (index > 0 && L.leak.test(sentence)) return ''
  // «Se recomienda imprimir en PLA» es un consejo, no un dato sobre el archivo: los dos primeros patrones son de material
  const active = L.advice.test(sentence) ? claims.filter((r) => !L.claims.slice(0, 2).includes(r)) : claims
  const hit = (s) => active.some((r) => r.test(s))
  if (!hit(sentence)) return sentence
  const end = sentence.match(/[.!?]+$/)?.[0] || '.'
  const body = sentence.slice(0, sentence.length - (sentence.match(/[.!?]+$/)?.[0].length || 0))
  const clauses = body.split(/,\s+/)
  const bad = clauses.map(hit)

  // El dato está en un inciso o al final: se quita ese trozo y lo que cuelga de él
  if (!bad[0]) {
    const keep = []
    let ok = true
    for (let i = 0; i < clauses.length; i += 1) {
      if (!bad[i]) { keep.push(clauses[i]); continue }
      if (!L.clauseStart.test(clauses[i]) || L.descriptive.test(clauses[i])) { ok = false; break }
      while (i + 1 < clauses.length && (bad[i + 1] || L.follow.test(clauses[i + 1]))) i += 1
      // Si detrás queda algo que no depende del dato, no se arriesga
      if (i + 1 < clauses.length) { ok = false; break }
    }
    const out = keep.join(', ')
    if (ok && wordCount(out) >= 4 && !/\b(?:y|and|que|that|de|of|con|with)$/i.test(out)) return `${out}${end}`
  }

  // «Fabricado con materiales duraderos, su diseño se integra…»: se conserva la segunda parte
  if (bad[0] && L.leadClaim.test(clauses[0])) {
    const rest = clauses.slice(1).join(', ')
    if (rest && !hit(rest) && L.restHasVerb.test(rest) && wordCount(rest) >= 4) return `${upper(rest)}${end}`
  }

  // La oración solo habla del archivo
  if (index > 0 && L.aboutFile.test(sentence) && !L.descriptive.test(sentence)) return ''

  // «Figura de una sola pieza que…»: se quita solo la expresión
  const inline = sentence.replace(L.onePiece, '')
  if (inline !== sentence && !hit(inline) && index === 0) return inline
  return null
}

/**
 * @param {string} text descripción
 * @param {'es'|'en'} lang idioma
 * @param {string} title título del asset: lo que diga el título se respeta
 * @returns {{ text: string, unresolved: number }} texto limpio y oraciones con datos dudosos que no se pudieron separar
 */
export function removeUnverifiedClaims(text, lang, title = '') {
  const L = LANG[lang]
  const original = cleanDescription(text)
  const context = `${title} ${original}`
  const articulated = L.articulated.test(context)
  const puzzle = /rompecabezas|puzzle|kit\s?card/i.test(context)
  const claims = L.claims.filter((r, i) => !r.test(title)
    // Un articulado se imprime montado y sin soportes; un rompecabezas tiene varias piezas: ahí el dato es cierto
    && !(articulated && (i === ONE_PIECE || i === NO_SUPPORTS))
    && !(puzzle && (i === MANY_PARTS || i === SEPARATE_PARTS)))
  let unresolved = 0
  let index = 0
  const out = cleanDescription(original.split('\n\n').map((p) => p.split(/(?<=[.!?])\s+(?=[\p{Lu}¿¡"«\d])/u).map((s) => {
    const result = cleanSentence(s, index, claims, L)
    index += 1
    if (result === null) { unresolved += 1; return s }
    if (result === s) return s
    const rest = `${original.replace(s, ' ')} ${result}`
    if (!names(s).every((n) => NOT_NAMES.test(n) || rest.includes(n))) { unresolved += 1; return s }
    return result
  }).filter(Boolean).join(' ')).join('\n\n'))
  if (wordCount(out) < MIN_WORDS && out !== original) return { text: original, unresolved: unresolved + 1 }
  return { text: out, unresolved }
}
