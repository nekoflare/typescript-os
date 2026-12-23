import { f, l, v } from "./a.dll/circle.js";
const attempt = (g) => {
  try {
    return String(g());
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};
export const seen = [() => v, () => l, () => f()].map(attempt).join(", ");
