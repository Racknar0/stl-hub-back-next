const replies = {
  es: {
    hello: '¡Hola! Puedo ayudarte a encontrar modelos STL, descargarlos o consultar los planes Premium.',
    identity: 'Soy Lía, la asistente virtual de STL Gratis. Puedo orientarte sobre el catálogo de modelos STL, las descargas y los planes Premium.',
    models: 'Abre el catálogo de modelos gratis para buscar archivos STL por nombre o explorar las categorías.',
    download: 'Abre la ficha del modelo y toca «Descargar». Allí verás las opciones disponibles para ese archivo.',
    freebies: 'Inicia sesión con tu cuenta gratuita y toca «Lanzar Dado» para revelar los modelos gratis del día. Si el juego te pide una opinión, puedes dejarla allí para desbloquear tu última tirada.',
    premium: 'Todos los planes Premium incluyen descargas ilimitadas del catálogo de STL Gratis mientras tu suscripción esté activa. Puedes comparar la duración y los precios en la página oficial de planes.',
    fallback: 'Puedo ayudarte con modelos STL gratis, descargas y planes Premium. ¿Sobre cuál quieres saber más?',
  },
  en: {
    hello: 'Hi! I can help you find STL models, download them, or check out the Premium plans.',
    identity: 'I’m Lía, the STL Gratis virtual assistant. I can help with the STL catalog, downloads, and Premium plans.',
    models: 'Open the free models catalog to look up STL files by name or browse the categories.',
    download: 'Open the model page and select Download. You’ll see the options available for that file.',
    freebies: 'Sign in with your free account and select “Roll Dice” to reveal today’s free models. If the game asks for a review, you can leave one there to unlock your last roll.',
    premium: 'Every Premium plan includes unlimited downloads from the STL Gratis catalog while your subscription is active. Compare plan durations and prices on the official plans page.',
    fallback: 'I can help with free STL models, downloads, and Premium plans. Which would you like to know more about?',
  },
  pt: {
    hello: 'Olá! Posso ajudar você a encontrar modelos STL, baixar arquivos ou consultar os planos Premium.',
    identity: 'Sou Lía, a assistente virtual do STL Gratis. Posso ajudar com o catálogo STL, os downloads e os planos Premium.',
    models: 'Abra o catálogo de modelos grátis para buscar arquivos STL pelo nome ou explorar as categorias.',
    download: 'Abra a página do modelo e toque em «Baixar». Lá você verá as opções disponíveis para o arquivo.',
    freebies: 'Entre com sua conta gratuita e toque em «Lançar dado» para revelar os modelos grátis do dia. Se o jogo pedir uma avaliação, você pode fazê-la ali para liberar a última jogada.',
    premium: 'Todos os planos Premium incluem downloads ilimitados do catálogo STL Gratis enquanto sua assinatura estiver ativa. Compare a duração e os preços na página oficial dos planos.',
    fallback: 'Posso ajudar com modelos STL gratuitos, downloads e planos Premium. Qual assunto você quer explorar?',
  },
  fr: {
    hello: 'Bonjour ! Je peux vous aider à trouver des modèles STL, à les télécharger ou à consulter les offres Premium.',
    identity: 'Je suis Lía, l’assistante virtuelle de STL Gratis. Je peux vous aider avec le catalogue STL, les téléchargements et les offres Premium.',
    models: 'Ouvrez le catalogue gratuit pour rechercher un fichier STL par son nom ou parcourir les catégories.',
    download: 'Ouvrez la fiche du modèle et choisissez « Télécharger » pour voir les options disponibles.',
    freebies: 'Connectez-vous avec votre compte gratuit et lancez le dé pour découvrir les modèles gratuits du jour. Si le jeu demande un avis, vous pouvez le laisser sur place pour débloquer votre dernier lancer.',
    premium: 'Toutes les offres Premium incluent des téléchargements illimités dans le catalogue STL Gratis pendant la durée de votre abonnement. Comparez les durées et les tarifs sur la page officielle des offres.',
    fallback: 'Je peux vous aider avec les modèles STL gratuits, les téléchargements et les offres Premium. Quel sujet vous intéresse ?',
  },
};

const languageHints = {
  es: /\b(hola|como|puedo|quiero|donde|cuando|cuanto|cuesta|precio|ayuda|gracias|descarg\w*|suscrip\w*|archivos?|ustedes|quien|eres|llamas|juego|lanz[ao]\w*)\b/g,
  en: /\b(hello|hi|hey|how|can|could|where|what|who|you|please|thanks|help|models?|free|download\w*|subscription|files?|pricing|price|cost|find|dice|roll)\b/g,
  pt: /\b(ola|oi|como|voce|voces|onde|quero|gostaria|obrigad[oa]|baix\w*|assin\w*|arquivos?|gratuitos?|preco|quem|chama|sao|jogo|jogar|lancar)\b/g,
  fr: /\b(bonjour|salut|comment|puis|je|vous|merci|telecharg\w*|modeles?|abonnement|fichiers?|combien|prix|cherche|sont|qui|etes|jeu)\b/g,
};

const topicHints = {
  premium: /\b(premium|planes?|plans?|planos?|precios?|price|pricing|cost|cuesta|preco|prix|tarifs?|suscrip\w*|subscription|assin\w*|abonnement|ilimitad\w*|illimit\w*|unlimited)\b/,
  download: /\b(descarg\w*|download\w*|baix\w*|telecharg\w*|mega)\b/,
  models: /\b(modelos?|models?|modeles?|gratis|gratuit\w*|free|catalog\w*|categor\w*|buscar|find|cherche\w*)\b/,
  hello: /\b(hola|hello|hi|hey|ola|oi|bonjour|salut)\b/,
};

const quickTopics = new Set(['models', 'download', 'premium', 'freebies']);
const identityHints = /\b(?:chatgpt|openai|gemini|(?:quien|que) eres|que modelo (?:eres|usas)|como te llamas|tu nombre|who are you|what (?:are you|model are you|model do you use)|your name|are you (?:a bot|an ai)|quem (?:e voce|voce e)|seu nome|qui (?:etes-vous|es-tu)|votre nom)\b/;
const freebiesHints = /\b(?:dados?|roll (?:the )?dice|dice game|jeu de des|freebies?|daily gifts|regalos del dia|modelos gratis del dia|modeles gratuits du jour|modelos gratis do dia|presentes do dia)\b/;
const siteContext = /\b(?:stl|mega|premium|suscri\w*|subscription|assinatura|abonnement|modelos?|models?|modeles?|descarg\w*|download\w*|baix\w*|telecharg\w*|ilimitad\w*|unlimited|illimit\w*)\b/;
const shortSupportQuestion = /^(?:cuanto cuesta|what does it cost|quanto custa|combien ca coute|planes?|plans?|planos?|precios?|pricing|tarifs?)$/;
const greeting = /^(?:hola|hello|hi|hey|ola|oi|bonjour|salut)[\s!.]*$/;

function detectTopic(message) {
  if (identityHints.test(message)) return 'identity';
  if (greeting.test(message)) return 'hello';
  if (freebiesHints.test(message)) return 'freebies';
  if (siteContext.test(message) || shortSupportQuestion.test(message)) {
    return Object.keys(topicHints).find((key) => topicHints[key].test(message));
  }
  return 'fallback';
}

export function getSupportReply(message, preferredLocale, quickTopic) {
  const fallbackLocale = typeof preferredLocale === 'string' && Object.hasOwn(replies, preferredLocale)
    ? preferredLocale : 'en';
  const hasQuickTopic = quickTopics.has(quickTopic);
  const normalized = message.toLowerCase().normalize('NFD').replace(/\p{Diacritic}/gu, '').replace(/^[¿¡\s]+|[?!\s]+$/gu, '');
  const scores = Object.entries(languageHints).map(([locale, hints]) => [
    locale, normalized.match(hints)?.length ?? 0,
  ]).sort((a, b) => b[1] - a[1]);
  const [detectedLocale, score] = scores[0];
  const locale = !hasQuickTopic && score > scores[1][1] ? detectedLocale : fallbackLocale;
  const topic = hasQuickTopic ? quickTopic : detectTopic(normalized);

  return { locale, text: replies[locale][topic ?? 'fallback'], topic: quickTopics.has(topic) ? topic : null };
}
