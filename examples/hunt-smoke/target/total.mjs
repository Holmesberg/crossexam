// Sums the prices of the lines in a cart, in cents.
export function total(lines) {
  return lines.reduce((sum, line) => sum + line.cents * line.quantity, 0);
}
