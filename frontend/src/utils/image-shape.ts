export type ImageShape = 'regular' | 'tall' | 'wide';

/** Use decoded dimensions; CDN filenames and message metadata are unreliable. */
export function imageShape(width: number, height: number): ImageShape {
  if (width <= 0 || height <= 0) return 'regular';
  if (height / width >= 2.5) return 'tall';
  if (width / height >= 2.5) return 'wide';
  return 'regular';
}
