/**
 * Reglas y control de calidad de las descripciones generadas con IA. Lo usan la subida por lotes y los dos
 * botones de Meta SEO del panel, para que todas las fichas salgan con el mismo criterio.
 */

/** Limpia espacios sobrantes conservando los párrafos (la ficha los muestra separados). */
export function cleanDescription(value) {
  return String(value || '')
    .replace(/\r/g, '')
    .split(/\n\s*\n/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n\n')
}

/** Instrucciones para redactar la descripción. Se insertan tal cual en los prompts. */
export const DESCRIPTION_RULES = [
  'REGLAS DE LA DESCRIPCION (español e inglés, cada una redactada con naturalidad en su idioma):',
  '- Entre 50 y 100 palabras por idioma, en DOS parrafos cortos separados por una linea en blanco (\\n\\n). Sin emojis ni markdown. Si hay poco que contar, mejor corta que con relleno.',
  '- Primer parrafo: que es y que se ve. Personaje y obra si se reconocen, pose, ropa, accesorios y base; en objetos utiles, para que sirve y como funciona. Empieza por lo que distingue a ESTE modelo, no por "Figura de", "Modelo 3D de" ni "Este modelo".',
  '- Segundo parrafo: un consejo concreto de impresion, pintura o montaje que salga de la forma de ESTE modelo (una espada fina, una capa en voladizo, una base ancha, una articulacion) y que no serviria igual para cualquier otro.',
  '- Afirma solo lo que se ve en las imagenes o lo que dice el titulo. Si no sabes algo, NO lo menciones: ni lo supongas ni avises de la duda.',
  '- No digas si es de una o varias piezas, ni medidas, escala, soportes incluidos o material, salvo que aparezca escrito en la imagen o en el titulo.',
  '- Si la imagen no coincide con el titulo, describe lo que muestra la imagen.',
  '- Si el contenido es para adultos, describe de forma sobria personaje, pose y escenario, sin detalles sexuales.',
  '- PROHIBIDO dudar: "parece ser", "parece estar", "aparenta", "posiblemente", "probablemente", "podria ser", "appears to be", "seems to", "likely", "possibly", "might be".',
  '- PROHIBIDAS las frases hechas: "ideal para", "perfecto para", "para coleccionistas", "alto nivel de detalle", "optimizado para impresion 3D", "captura la esencia", "impresionante", y sus equivalentes en ingles ("ideal for", "perfect for", "high level of detail", "optimized for 3D printing", "captures the essence", "stunning").',
  '- Los ejemplos muestran el tono. No copies sus frases ni sus consejos.',
].join('\n')

/** Tres tipos de modelo distintos (figura, objeto útil y articulado) para que la IA no calque siempre la misma estructura. */
const EXAMPLES = [
  {
    es: 'Pinky y Cerebro subidos a un trozo de queso lleno de agujeros. Cerebro está de pie con la mano en la barbilla, maquinando su próximo plan, y Pinky se apoya en su cabeza con esa cara despistada de siempre. La base redonda imita una trampa para ratones.\n\nLas colas, las orejas y los dedos son finos, así que retira los soportes con calma. El queso amarillo y las narices rojas dan mucho juego al pintarlo con pocos colores.',
    en: 'Pinky and the Brain standing on a chunk of holey cheese. Brain has a hand on his chin, plotting the next scheme, while Pinky leans on his head with his usual clueless look. The round base mimics a mousetrap.\n\nTails, ears and fingers are thin, so take your time removing supports. Yellow cheese and red noses go a long way even if you only paint with a few colours.',
  },
  {
    es: 'Soporte de pared para guardar juntos el mando DualSense y los auriculares. El mando blanco de PS5 queda arriba, sujeto por una pieza con el logotipo de PlayStation, y los cascos cuelgan de un gancho justo debajo.\n\nEl gancho trabaja a palanca, así que imprímelo de lado para que las capas no se abran con el peso. Fíjalo a la pared con algo más que cinta fina.',
    en: 'A wall mount that stores the DualSense controller and headphones together. The white PS5 pad sits on top, held by a part bearing the PlayStation logo, and the headset hangs from a hook just below.\n\nThe hook works as a lever, so print it on its side to stop layers from opening under load. Use something stronger than thin tape to fix it to the wall.',
  },
  {
    es: 'Ornitorrinco flexible de bolsillo, con el cuerpo cubierto de rombos que se doblan en todas direcciones, pico ancho, ojos grandes y patitas negras. En la foto hay tres, en crema, marrón y morado, y dos llevan anilla de llavero.\n\nPico y patas en negro con un cambio de filamento. No aceleres la impresión: los rombos están unidos por dentro y un fallo los suelda.',
    en: 'Flexible pocket platypus, its body covered in diamonds that bend every way, with a wide bill, big eyes and little black feet. The photo has three, in cream, brown and purple, two of them with keyrings.\n\nBill and feet in black with a filament change. Don\'t rush the print: the diamonds are linked inside and any fault fuses them.',
  },
]

export const DESCRIPTION_PROMPT = `${DESCRIPTION_RULES}\n\nEJEMPLOS DE DESCRIPCION:\n${EXAMPLES.map((e) => JSON.stringify(e)).join('\n')}`

// «Parece un trofeo» es una comparación válida; lo que se bloquea es la duda sobre el propio modelo
const BANNED = [
  /\bparecen?\s+(?:ser|estar|tener|incluir|consistir|contar|compuest[oa]s?|diseñad[oa]s?|hech[oa]s?)\b/i,
  /\baparentan?\b/i,
  /\b(?:posible|probable)mente\b/i,
  /\bpodrían?\s+(?:ser|estar|tener|tratarse|incluir)\b/i,
  /\b(?:appears?|appearing|seems?|seeming)\s+(?:to|like)\b/i,
  /\b(?:likely|possibly|probably)\b/i,
  /\b(?:might|could)\s+(?:be|have)\b/i,
  /\b(?:una\s+sola\s+pieza|pieza\s+única|single[- ]piece)\b/i,
  /\bideal(?:es)?\s+(?:para|for|as)\b/i,
  /\bperfect[oa]s?\s+para\b/i,
  /\bperfect\s+(?:for|as)\b/i,
  /\b(?:para\s+coleccionistas|for\s+collectors)\b/i,
  /\b(?:alto|gran)\s+nivel\s+de\s+detalle\b|\bnivel\s+de\s+detalle\s+(?:es\s+)?(?:muy\s+)?alto\b/i,
  /\bhigh(?:ly)?\s+(?:level\s+of\s+detail|detailed)\b|\blevel\s+of\s+detail\s+is\s+(?:very\s+)?high\b/i,
  /\boptimizad[oa]s?\s+para\b|\boptimi[sz]ed\s+for\b/i,
  /\bcapturan?\s+(?:la|toda\s+la)\s+esencia\b|\bcaptur(?:es?|ing)\s+the\s+(?:very\s+)?essence\b/i,
  /\bimpresionantes?\b|\bstunning\b/i,
]

/** Frases prohibidas encontradas en un texto, tal como aparecen. */
export function findDescriptionIssues(text) {
  return BANNED.map((re) => String(text || '').match(re)?.[0]).filter(Boolean)
}

/** Quita las oraciones con frases prohibidas. Es el último recurso cuando la IA insiste. */
export function dropBannedSentences(text) {
  return cleanDescription(cleanDescription(text)
    .split('\n\n')
    .map((p) => p.split(/(?<=[.!?])\s+/).filter((s) => !findDescriptionIssues(s).length).join(' '))
    .join('\n\n'))
}

/**
 * Revisa el par de descripciones y, si trae frases prohibidas, pide a la IA una única corrección (solo texto,
 * sin reenviar imágenes). Lo que siga mal se elimina oración a oración.
 * @param {{es: string, en: string}} pair
 * @param {(prompt: string) => Promise<{es?: string, en?: string}|null>} rewrite llamada a la IA que devuelve el par corregido
 */
export async function polishDescriptionPair(pair, rewrite) {
  let es = cleanDescription(pair?.es)
  let en = cleanDescription(pair?.en)
  const issues = [...findDescriptionIssues(es), ...findDescriptionIssues(en)]
  if (!issues.length) return { es, en }

  try {
    const fixed = await rewrite([
      'Corrige esta descripcion bilingue de un modelo 3D. Reescribe solo las oraciones con las frases señaladas y deja el resto igual.',
      `Frases que no pueden aparecer: ${issues.map((i) => `"${i}"`).join(', ')}.`,
      'No añadas datos nuevos. Si una oracion solo expresa una duda o un elogio generico, eliminala.',
      DESCRIPTION_RULES,
      'Responde SOLO JSON con forma {"es":"...","en":"..."}.',
      JSON.stringify({ es, en }),
    ].join('\n\n'))
    es = cleanDescription(fixed?.es) || es
    en = cleanDescription(fixed?.en) || en
  } catch (err) {
    console.warn('[AI][DESCRIPTION] No se pudo corregir la descripción:', err?.message || err)
  }

  // Si al quitar oraciones no queda nada, se conserva el texto: mejor una muletilla que una ficha vacía
  return { es: dropBannedSentences(es) || es, en: dropBannedSentences(en) || en }
}

/** Esquema JSON del par { es, en } para la llamada de corrección. */
export const DESCRIPTION_PAIR_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['es', 'en'],
  properties: { es: { type: 'string' }, en: { type: 'string' } },
}
