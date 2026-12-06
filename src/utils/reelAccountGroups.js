// Grupos de STL HUB: la variante depende de la marca, nunca del orden de selección.
const GROUPS = [
  { id: 'gratis', label: 'Gratis', variantIndex: 0, variantLabel: 'Original', aliases: ['stlgratis', 'stlhub'] },
  { id: 'free', label: 'Free', variantIndex: 1, variantLabel: 'Espejo', aliases: ['stlfree'] },
  { id: 'premium', label: 'Premium', variantIndex: 2, variantLabel: 'Espejo + inclinación', aliases: ['stlpremium'] },
];

export function accountGroup(account = {}) {
  for (const value of [account.username, account.pageName, account.name]) {
    const normalized = String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const group = GROUPS.find(g => g.aliases.includes(normalized));
    if (group) {
      const { aliases, ...publicGroup } = group;
      return publicGroup;
    }
  }
  return null;
}

export const withAccountGroup = (account) => ({ ...account, group: accountGroup(account) });
export const accountVariantIndex = (account, fallbackIndex = 0) => accountGroup(account)?.variantIndex ?? fallbackIndex;

// El destino original conserva "threads" para reconocer publicaciones anteriores.
export function buildThreadsTargets(accounts, post, instagramAccounts = [], { expand = false } = {}) {
  const saved = post.results?._threadsTargets;
  const existing = post.results?.threads;
  let selected = Array.isArray(saved) ? saved
    : existing ? [{ key: 'threads', accountId: existing.accountId || accounts.find(a => a.legacyResultKey)?.id, username: existing.username }]
      : accounts.map(a => ({ key: a.legacyResultKey ? 'threads' : `threads:${a.id}`, accountId: a.id }));
  // Solo una petición manual puede añadir conexiones posteriores al intento guardado.
  if (expand) {
    selected = [...selected];
    for (const account of accounts) {
      const key = account.legacyResultKey ? 'threads' : `threads:${account.id}`;
      if (!selected.some(t => t.accountId === account.id || t.key === key)) selected.push({ key, accountId: account.id });
    }
  }
  return selected.map(item => {
    const account = accounts.find(a => a.id === item.accountId);
    const identity = account || item;
    const group = accountGroup(identity);
    const channelIndex = item.channelIndex ?? accountVariantIndex(identity);
    const instagram = group && instagramAccounts.find(a => accountGroup(a)?.id === group.id);
    return {
      ...item,
      username: account?.username || item.username,
      group,
      channelIndex,
      caption: (instagram && post.instagramVariants?.[instagram.id]?.caption) || post.caption,
      delayMin: channelIndex > 0 ? (2 * channelIndex - 1) * 60 : 0,
    };
  });
}
