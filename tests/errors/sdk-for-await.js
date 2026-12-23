// sdk error 3:3: `for await` is for the bundler to lower
async function f(o) {
  for await (const x of o) x();
}
f();
