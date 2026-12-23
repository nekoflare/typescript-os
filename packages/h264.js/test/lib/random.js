/** Numbers that look random, below `n`, always the same ones for a seed (xorshift). */
export function random(seed) {
  let s = Math.imul(seed + 1, 0x9e3779b1) | 1;
  return (n) => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return Math.floor(((s >>> 0) / 2 ** 32) * n);
  };
}
