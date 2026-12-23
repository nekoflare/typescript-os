import { log } from "../log.js";
import { twice } from "../b.dll/twice.js";
import { own } from "./own.js";

log("a.dll/values evaluated");
export function add(a, b) {
  return own(a + b);
}
export let count = 0;
export function bump() {
  return ++count;
}
export class Counter {
  constructor(n) {
    this.n = n;
  }
  next() {
    return this.n++;
  }
}
export const shout = (s) => twice(s) + "!";
export const list = [twice(1), twice(2)];
export var table = new Float64Array(8).fill(0.5);
export let later;
later = "set later";
