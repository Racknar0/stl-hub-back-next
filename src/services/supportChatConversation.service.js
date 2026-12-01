import { getSupportReply } from './supportChat.service.js';
import { searchSupportCatalog } from './supportChatCatalog.service.js';
import { getGeminiChatDecision } from './supportChatGemini.service.js';

export const supportChatShortcuts = new Set(['models', 'download', 'premium', 'freebies', 'ai_search']);

const copy = {
  es: {
    abilities: 'Puedo buscar modelos STL y mostrarte fichas del catálogo, explicarte cómo usar la búsqueda con IA o por foto y guiarte con descargas, reportes, regalos del día y planes. ¿Qué modelo te gustaría encontrar?',
    ai_search: 'Elige «Búsqueda IA» en la barra del sitio y describe lo que quieres imprimir. Puedes incluir el objeto, estilo y pose. Por ejemplo, «dragón articulado de alas pequeñas». Si sabes el nombre, usa «Texto Exacto».',
    image_search: 'Selecciona «Búsqueda IA» y pulsa el icono de imagen. Elige una foto o arrástrala a la barra. Puedes escribir un detalle adicional, como «busco una versión articulada», antes de tocar la lupa.',
    report: 'Abre la ficha del modelo y pulsa «Reportar link caído». Indica el mensaje que aparece o en qué paso falla la descarga.',
    support_issue: 'Cuéntame en qué parte ocurrió el problema. Puedes elegir descarga, cuenta, pago u otro tema para que revisemos tu caso.',
    askModel: '¿Qué modelo quieres encontrar? Puedes decirme el nombre o describir su estilo, pose o uso.',
    found: 'Encontré estas coincidencias en el catálogo. Puedes abrir una ficha, ver más resultados o pedirme que afine la búsqueda.',
    noResults: 'No encontré coincidencias con esa búsqueda. ¿Probamos con otro nombre o una descripción más corta?',
    noFreeResults: 'No encontré coincidencias entre los modelos gratis de hoy. Podemos buscar otros modelos gratis o ampliar la búsqueda si quieres.',
    unavailable: 'El catálogo no respondió en este momento. Puedes abrir el buscador con esta misma consulta.',
    thanks: '¡Con gusto! Si quieres, podemos seguir afinando la búsqueda.',
  },
  en: {
    abilities: 'I can find STL models, show you catalog listings, explain AI and image search, and help with downloads, reports, daily gifts, and plans. What would you like to find?',
    ai_search: 'Choose «AI Search» in the site header and describe what you want to print. Add the subject, style or pose, for example “articulated dragon with small wings”. Use «Exact Match» when you know the name.',
    image_search: 'Choose «AI Search» and click the image icon. Upload or drag in a photo, add optional context such as “an articulated version”, then select Search.',
    report: 'Open the model page and select «Report broken link». Include the error you see or the step where the download gets stuck.',
    support_issue: 'Tell me where you ran into trouble. You can choose downloads, account, payment, or another topic so we can look into it.',
    askModel: 'What model are you looking for? Tell me its name or describe its style, pose or purpose.',
    found: 'I found these matches in the catalog. Open a model, see more results, or ask me to refine the search.',
    noResults: 'I couldn’t find a match. Would you like to try a different name or a shorter description?',
    noFreeResults: 'I couldn’t find a match in today’s free models. We can look for other free models or broaden the search.',
    unavailable: 'The catalog did not respond. You can open the site search with the same query.',
    thanks: 'You’re welcome! I can keep refining the search with you.',
  },
  pt: {
    abilities: 'Posso buscar modelos STL, mostrar opções do catálogo, ensinar a busca com IA ou por foto e ajudar com downloads, relatos, presentes do dia e planos. O que você quer encontrar?',
    ai_search: 'Escolha o modo de busca com IA na barra do site e descreva o objeto, o estilo ou a pose. Por exemplo, «dragão articulado com asas pequenas». Use a busca por texto se souber o nome.',
    image_search: 'Selecione a busca com IA e toque no ícone de imagem. Escolha ou arraste uma foto e, se quiser, digite um detalhe antes de tocar na lupa.',
    report: 'Abra a página do modelo e selecione a opção de reportar o link quebrado. Informe o erro ou em qual etapa o download parou.',
    support_issue: 'Conte onde aconteceu o problema. Você pode escolher download, conta, pagamento ou outro assunto para que possamos analisá-lo.',
    askModel: 'Qual modelo você procura? Diga o nome ou descreva seu estilo, pose ou finalidade.',
    found: 'Encontrei estas opções no catálogo. Você pode abrir um modelo, ver mais resultados ou me pedir uma busca mais específica.',
    noResults: 'Não encontrei resultados. Quer tentar outro nome ou uma descrição mais curta?',
    noFreeResults: 'Não encontrei resultados entre os modelos grátis de hoje. Podemos procurar outros modelos grátis ou ampliar a busca.',
    unavailable: 'O catálogo não respondeu agora. Você pode abrir a busca do site com a mesma consulta.',
    thanks: 'De nada! Posso continuar refinando a busca com você.',
  },
  fr: {
    abilities: 'Je peux trouver des modèles STL, montrer les fiches du catalogue, expliquer la recherche IA ou par photo et vous aider avec les téléchargements, les signalements, les cadeaux et les offres. Que cherchez-vous ?',
    ai_search: 'Choisissez la recherche IA dans la barre du site et décrivez l’objet, son style ou sa pose. Par exemple, «dragon articulé aux petites ailes». Si vous connaissez son nom, utilisez la recherche par texte.',
    image_search: 'Choisissez la recherche IA, puis cliquez sur l’icône d’image. Sélectionnez ou glissez une photo, ajoutez un détail si vous le souhaitez, puis cliquez sur la loupe.',
    report: 'Ouvrez la fiche du modèle et utilisez l’option pour signaler un lien cassé. Indiquez le message d’erreur ou l’étape où le téléchargement se bloque.',
    support_issue: 'Dites-moi où le problème est survenu. Vous pouvez choisir téléchargement, compte, paiement ou un autre sujet pour que nous puissions examiner votre demande.',
    askModel: 'Quel modèle cherchez-vous ? Donnez-moi son nom ou décrivez son style, sa pose ou son usage.',
    found: 'J’ai trouvé ces modèles dans le catalogue. Vous pouvez ouvrir une fiche, voir plus de résultats ou me demander d’affiner la recherche.',
    noResults: 'Je n’ai trouvé aucune correspondance. Voulez-vous essayer un autre nom ou une description plus courte ?',
    noFreeResults: 'Je n’ai rien trouvé parmi les modèles gratuits du jour. Nous pouvons chercher d’autres modèles gratuits ou élargir la recherche.',
    unavailable: 'Le catalogue ne répond pas pour le moment. Vous pouvez ouvrir la recherche du site avec la même requête.',
    thanks: 'Avec plaisir ! Je peux vous aider à affiner la recherche.',
  },
};

const actions = {
  ai_search: ['ai_search', 'image_search'],
  image_search: ['image_search'],
  report: ['report'],
  premium: ['plans'],
  freebies: ['freebies'],
};
const identity = /\b(?:quien eres|que modelo (?:eres|usas)|como te llamas|who are you|what model|quem e voce|qui es-tu|eres chatgpt)\b/u;
const abilities = {
  es: /\b(?:que (?:puedes|sabes) hacer|para que sirves|como me puedes ayudar)\b/u,
  en: /\b(?:what can you do|how can you help)\b/u,
  pt: /\b(?:o que (?:voce pode fazer|voce faz|sabe fazer)|como (?:pode|voce pode) (?:me )?ajudar)\b/u,
  fr: /\b(?:que peux-tu faire|que pouvez-vous faire|comment (?:peux-tu|pouvez-vous) m[’']aider)\b/u,
};
const supportIssues = {
  es: /^(?:tengo un problema|necesito ayuda)[.!]*$/u,
  en: /^(?:i have (?:an issue|a problem)|i need help)[.!]*$/u,
  pt: /^(?:tenho um problema|preciso de ajuda)[.!]*$/u,
  fr: /^(?:j[’']ai un probleme|j[’']ai besoin d[’']aide)[.!]*$/u,
};
const reportRequest = /\b(?:reportar|report(?: a)? broken|link caido|enlace (?:caido|roto)|broken link|link quebrado|lien casse|signaler)\b/u;
const imageHelp = /\b(?:busca\w* (?:por|con|com)(?: una?| uma)? (?:imagen|imagem|foto)|image search|search (?:by|with)(?: an?)? (?:image|photo)|recherche par image|recherch\w* (?:avec|par) (?:une )?(?:image|photo)|subir (?:una )?foto)\b/u;
const aiHelp = /\b(?:busc(?:ar|o|as) con ia|busqueda (?:con )?ia|buscador (?:con )?ia|ai search|search (?:with|using) ai|busc\w* (?:com|por) ia|pesquis\w* com ia|recherche ia)\b/u;
const searchRequest = /\b(?:busco|busca(?:me|r)?|encontrar|quiero|muestrame|tienes|looking for|find|show me|look for|i want|quero|procur\w*|encontre|mostre|cherche|trouv\w*|montrez)\b/u;
const printerModel = /\b(?:stl|figur\w*|miniatur\w*|dragon\w*|dragao|dinosaur\w*|soporte|stand|support|cosplay|printable|articulad\w*|articule|articulated)\b/u;
const freePlan = /\b(?:gratis|gratuit\w*|free|sem pagar|sin pagar|sans payer)\b/u;
const paidPlan = /\b(?:(?:solo|only|just|somente|apenas|seulement) premium|premium only)\b/u;
const clearPlan = /\b(?:tambien premium|(?:include|show) (?:paid|premium)|incluir premium|tambem premium|peu importe|sin filtro|cualquier plan|any plan)\b/u;
const filterOnly = /^(?:(?:y|ahora|e|and|now|maintenant|agora)\s+)?(?:(?:solo|only|just|somente|apenas|seulement)\s+)?(?:gratis|free|gratuit\w*|premium)$/u;
const refinement = /^(?:(?:y|e|et|and|ahora|agora|now|maintenant|mejor|mais)\s+)|\b(?:solo|only|just|somente|apenas|seulement|mas peque\w+|smaller|mais pequen\w+|plus peti\w+|esos|esas|those|desses|ceux|parecid\w*|similar\w*)\b/u;
const exactSearch = /\b(?:texto exacto|por nombre|nombre exacto|exact match|exact name|by name|nome exato|par nom|nom exact)\b/u;
const greetings = /^(?:hola|hello|hi|hey|ola|oi|bonjour|salut)[\s!.]*$/u;
const thanks = /^(?:muchas gracias|gracias|thanks|thank you|obrigad[oa]|merci)[\s.!]*$/u;

function fixedReply(message, locale, topic) {
  if (topic === 'plans') topic = 'premium';
  const known = copy[locale][topic];
  const response = known ? { locale, topic: actions[topic] ? topic : null, text: known }
    : getSupportReply(message, locale, topic);
  if (actions[response.topic]) response.actions = actions[response.topic];
  return response;
}

function bounded(value, max) {
  return typeof value === 'string' ? value.trim().replace(/\s+/gu, ' ').slice(0, max) : '';
}

function fallbackQuery(message) {
  return bounded(message
    .replace(/^[¿¡\s]+|[?!\s]+$/gu, '')
    .replace(/^(?:(?:hola|oye|l[ií]a|hi|hello|ol[aá]|bonjour)[!,.\s]+)?(?:me puedes (?:buscar|mostrar)|puedes (?:buscar|mostrar)|estoy buscando|busco|búscame|busca|quiero|mu[eé]strame|tienes|find|show me|i(?:'m| am) looking for|i want|quero|procuro|je cherche|montrez-moi)\s+/iu, '')
    .replace(/^(?:un|una|uno|um|uma|el|la|a|an|the|le|les|des)\s+/iu, '')
    .replace(/\b(?:modelos? (?:stl|3d)|stl|gratis|free|gratuit(?:e|es|s)?|somente|solo|only|premium)\b/giu, '')
    .replace(/^\s*(?:de|del|of|du|des)\s+/iu, '')
    .replace(/\bspider[-\s]*man\b/giu, 'spider man'), 160);
}

function proposedSearch({ message, normalized, decision, previousSearch, followup }) {
  let plan = followup ? previousSearch.plan : undefined;
  if (clearPlan.test(normalized)) plan = undefined;
  else if (freePlan.test(normalized)) plan = 'free';
  else if (paidPlan.test(normalized) || (filterOnly.test(normalized) && normalized.endsWith('premium'))) plan = 'premium';
  else if (['free', 'premium'].includes(decision?.plan) && !followup) plan = decision.plan;

  const modelQuery = decision?.intent === 'search' ? bounded(decision.query, 160) : '';
  const fallback = fallbackQuery(message);
  let q = modelQuery || fallback;
  if (followup) {
    if (filterOnly.test(normalized) || clearPlan.test(normalized)) q = previousSearch.q;
    else if (!modelQuery) q = bounded(`${previousSearch.q} ${fallback}`, 160);
  }
  const isAi = !exactSearch.test(normalized) && (decision?.intent === 'search'
    ? decision.searchMode !== 'text' : (followup ? previousSearch.isAi : true));
  const search = { q, isAi };
  if (plan) search.plan = plan;
  if (followup && previousSearch.categories) search.categories = previousSearch.categories;
  if (followup && previousSearch.tags) search.tags = previousSearch.tags;
  return search;
}

export async function getConversationReply(message, preferredLocale, quickTopic, history = []) {
  const last = history.at(-1);
  const base = getSupportReply(message, last?.locale || preferredLocale, quickTopic);
  let locale = base.locale;
  if (supportChatShortcuts.has(quickTopic)) {
    return fixedReply(message, locale, quickTopic === 'models' ? 'askModel' : quickTopic);
  }
  const normalized = message.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/^[¿¡\s]+|[?!\s]+$/gu, '');
  if (identity.test(normalized) || (greetings.test(normalized) && !history.length)) return base;
  const abilitiesLocale = Object.keys(abilities).find((language) => abilities[language].test(normalized));
  if (abilitiesLocale) return fixedReply(message, abilitiesLocale, 'abilities');
  if (thanks.test(normalized)) return fixedReply(message, locale, 'thanks');
  const issueLocale = Object.keys(supportIssues).find((language) => supportIssues[language].test(normalized));
  if (issueLocale) return { locale: issueLocale, topic: 'report', text: copy[issueLocale].support_issue, actions: actions.report };
  if (reportRequest.test(normalized)) return fixedReply(message, locale, 'report');
  if (imageHelp.test(normalized)) return fixedReply(message, locale, 'image_search');
  if (aiHelp.test(normalized) && !searchRequest.test(normalized.replace(aiHelp, ''))) return fixedReply(message, locale, 'ai_search');
  if (base.topic === 'freebies') return fixedReply(message, locale, 'freebies');

  const previousSearch = [...history].reverse().find((turn) => turn.resultData?.search?.q)?.resultData.search;
  const onlyFilter = filterOnly.test(normalized) || clearPlan.test(normalized);
  if (onlyFilter && !previousSearch) return fixedReply(message, locale, freePlan.test(normalized) ? 'freebies' : 'premium');
  const followup = Boolean(previousSearch && (onlyFilter || refinement.test(normalized)));
  const afterPrompt = Object.values(copy).some((entry) => entry.askModel === last?.answer || entry.abilities === last?.answer);
  const looksLikeQuery = /[\p{L}\p{N}]/u.test(fallbackQuery(message)) && normalized.split(/\s+/u).length <= 9;
  const catalogTopic = base.topic === null || base.topic === 'models';
  const explicitSearch = (searchRequest.test(normalized) && (printerModel.test(normalized) || (looksLikeQuery && catalogTopic)))
    || (afterPrompt && looksLikeQuery && catalogTopic);
  const decision = onlyFilter ? null : await getGeminiChatDecision({ message, locale, history, previousSearch });
  if (typeof decision?.locale === 'string' && Object.hasOwn(copy, decision.locale)) locale = decision.locale;
  if (decision?.intent === 'search' || onlyFilter || ((followup || explicitSearch) && (!decision || decision.intent === 'out_of_scope'))) {
    const search = proposedSearch({ message, normalized, decision, previousSearch, followup });
    if (!search.q || !/[\p{L}\p{N}]/u.test(search.q)) return fixedReply(message, locale, 'askModel');
    const strings = copy[locale];
    try {
      const result = await searchSupportCatalog(search, locale);
      const text = result.results.length ? strings.found : (search.plan === 'free' ? strings.noFreeResults : strings.noResults);
      return { locale, topic: 'models', text, ...result };
    } catch (error) {
      console.warn('[Lía] Catálogo no disponible:', error.code ?? error.name);
      return { locale, topic: 'models', text: strings.unavailable, search };
    }
  }

  if (decision?.intent && !['chat', 'out_of_scope'].includes(decision.intent)) return fixedReply(message, locale, decision.intent);
  const generated = typeof decision?.text === 'string' ? decision.text.trim().slice(0, 800) : '';
  if (generated && !/https?:\/\/|\[[^\]]+\]\(/iu.test(generated)) return { locale, topic: null, text: generated };
  return fixedReply(message, locale, base.topic);
}
