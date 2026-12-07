// A method with a closure in it, called where code is hot (in a loop):
// the closure's `this` and the method's parameters are the method's own,
// so it isn't compiled in place.
import { print } from "jsos:intrinsics";

class Signal {
  waiters = [];
  wait() {
    return new Promise((resolve) => this.waiters.push(resolve));
  }
  wake() {
    const w = this.waiters;
    this.waiters = [];
    for (const f of w) f();
  }
}

class Node {
  constructor(size) {
    this.inode = { size };
  }
  blocks(n) {
    return Array.from({ length: n }, (_, i) => () => this.inode.size + i);
  }
  sum(n) {
    let t = 0;
    for (const f of this.blocks(n)) t += f();
    return t;
  }
  adder(k) {
    return (x) => x + k;
  }
}

const s = new Signal();
let woken = 0;
for (let i = 0; i < 3; i++) s.wait().then(() => woken++);
s.wake();

const nodes = [new Node(10), new Node(20)];
let total = 0;
for (let i = 0; i < 4; i++) for (const n of nodes) total += n.sum(3) + n.adder(i)(1);
print(total);
Promise.resolve().then(() => Promise.resolve()).then(() => print(`woken ${woken}`));
