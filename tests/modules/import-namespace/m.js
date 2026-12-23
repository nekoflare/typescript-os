export let b = 1;
export const a = 2;
export function f() {}
export { a as "10", a as "2", a as "z y", a as "é", a as "Z" };
export let n = NaN;
export const bump = () => { b++; };
export let later;
export function setLater(v) { later = v; }
