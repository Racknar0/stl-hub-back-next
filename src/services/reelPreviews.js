// Solo para la respuesta del panel. La portada enviada a cada red sigue en su plan.
export async function addReelPreviews(db, posts) {
  const covers = new Map();
  for (const post of posts) {
    const cover = post.trendInfo?.plan?.cover;
    if (post.videoPath && cover && !covers.has(post.videoPath)) covers.set(post.videoPath, cover);
  }
  const missing = new Set();
  for (const post of posts) {
    post.previewImage = post.trendInfo?.plan?.cover || covers.get(post.videoPath) || null;
    if (!post.previewImage && post.assetId) missing.add(post.assetId);
  }
  if (!missing.size) return;
  // Los históricos no tienen portada. Una consulta para todos los modelos visibles.
  const assets = await db.asset.findMany({
    where: { id: { in: [...missing] } },
    select: { id: true, images: true },
  });
  const photos = new Map();
  for (const { id, images } of assets) {
    let list = images;
    if (typeof list === 'string') {
      try { list = JSON.parse(list); } catch { continue; }
    }
    if (!Array.isArray(list)) continue;
    const image = list.find(s => typeof s === 'string' && /^\/?(?:uploads\/)?images\/.+\.(webp|png|jpe?g|avif)$/i.test(s));
    if (image) photos.set(id, image);
  }
  for (const post of posts) post.previewImage ??= photos.get(post.assetId) || null;
}
