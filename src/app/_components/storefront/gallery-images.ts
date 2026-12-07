/** The sheet's images: the gallery when the menu carries one, else the single
 *  legacy image (a cart line or cached menu from before the gallery). */
export function galleryImages(p: { images?: string[] | null; imageUrl: string | null }): string[] {
  if (p.images && p.images.length > 0) return p.images;
  return p.imageUrl ? [p.imageUrl] : [];
}
