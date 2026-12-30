export function compareDownloads(a, b) {
    return (b.downloads ?? 0) - (a.downloads ?? 0) || b.id - a.id;
}

export function semanticSearchLimit(page, size, max, byDownloads) {
    // Ampliar los candidatos en páginas posteriores desplazaría los resultados ya vistos.
    return byDownloads ? max : Math.min(max, Math.max(200, (page + 1) * size * 3));
}

export async function textSearchMatches(asset, { where, conditions, byDownloads, orderBy, take, select }) {
    const filtered = condition => ({ ...where, AND: [...(where.AND || []), condition] });
    const anyMatch = filtered({ OR: conditions });
    if (byDownloads) {
        // Una única consulta ordena todas las coincidencias antes del límite, sin duplicados entre grupos.
        const combined = await asset.findMany({ where: anyMatch, orderBy, take, select });
        return { combined, total: combined.length };
    }

    // La relevancia original prioriza título, etiquetas, categorías y descripción, en ese orden.
    const total = await asset.count({ where: anyMatch });
    const seen = new Set();
    const combined = [];
    for (const condition of conditions) {
        const rows = await asset.findMany({ where: filtered(condition), orderBy, take, select });
        for (const row of rows) {
            if (seen.has(row.id)) continue;
            seen.add(row.id);
            combined.push(row);
        }
    }
    return { combined, total };
}
