import { print, gc } from "jsos:intrinsics";

// Many collections happen while these structures are live and growing.
let list = [];
let index = {};
for (let i = 0; i < 3000; i++) {
  let item = { id: i, name: "item" + i, tags: ["t" + (i % 7), "u" + (i % 3)] };
  list[i] = item;
  index["k" + i] = item;
  // garbage
  for (let j = 0; j < 20; j++) {
    let junk = { j: j, s: "junk" + j + i, a: [j, j, j] };
  }
}
gc();
let ok = 0;
for (let i = 0; i < 3000; i++) {
  let item = index["k" + i];
  if (item === list[i] && item.id === i && item.name === "item" + i && item.tags[0] === "t" + (i % 7)) ok++;
}
print(ok);
let keys = 0;
for (let k in index) keys++;
print(keys);
print(list[2999].tags);
