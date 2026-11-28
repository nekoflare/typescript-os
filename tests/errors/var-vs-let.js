// error 5:9: Identifier `x` has already been declared
function f() {
  {
    let x = 1;
    var x = 2;
  }
}
