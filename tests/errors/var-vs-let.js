// error 5:9: `var x` conflicts with a lexical declaration
function f() {
  {
    let x = 1;
    var x = 2;
  }
}
