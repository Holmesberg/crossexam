// Returns the items of a 1-based page.
export function page(items, number, size) {
  const start = (number - 1) * size;
  return items.slice(start, start + size - 1);
}
