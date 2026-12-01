// An unchanged line maps to its source line. Edited or ambiguous lines have no origin.
export function lineMap(
  base: string[],
  working: string[],
): Array<number | undefined> {
  const map = new Array<number | undefined>(working.length);
  let start = 0,
    oldEnd = base.length,
    newEnd = working.length;
  while (start < oldEnd && start < newEnd && base[start] === working[start]) {
    map[start] = start;
    start++;
  }
  while (
    start < oldEnd &&
    start < newEnd &&
    base[oldEnd - 1] === working[newEnd - 1]
  ) {
    map[--newEnd] = --oldEnd;
  }
  const width = oldEnd - start,
    height = newEnd - start;
  if (!width || !height) return map;
  // Bound memory for large replacements. Only unique, ordered anchors are attributed in that case.
  if (width * height > 1_000_000) {
    const unique = new Map<string, number>();
    for (let i = start; i < oldEnd; i++)
      unique.set(base[i], unique.has(base[i]) ? -1 : i);
    const counts = new Map<string, number>();
    for (let i = start; i < newEnd; i++)
      counts.set(working[i], (counts.get(working[i]) ?? 0) + 1);
    let last = start - 1;
    for (let i = start; i < newEnd; i++) {
      const old = unique.get(working[i]);
      if (old !== undefined && old > last && counts.get(working[i]) === 1) {
        map[i] = old;
        last = old;
      }
    }
    return map;
  }
  const stride = width + 1;
  const lengths = new Uint32Array((height + 1) * stride);
  for (let y = height - 1; y >= 0; y--)
    for (let x = width - 1; x >= 0; x--) {
      const i = y * stride + x;
      lengths[i] =
        base[start + x] === working[start + y]
          ? 1 + lengths[i + stride + 1]
          : Math.max(lengths[i + 1], lengths[i + stride]);
    }
  let x = 0,
    y = 0;
  while (x < width && y < height) {
    if (base[start + x] === working[start + y]) {
      map[start + y] = start + x;
      x++;
      y++;
    } else if (lengths[y * stride + x + 1] > lengths[(y + 1) * stride + x]) x++;
    else y++;
  }
  return map;
}
