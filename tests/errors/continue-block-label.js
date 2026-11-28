// error 4:14: A `continue` statement can only jump to a label of an enclosing `for`, `while` or `do while` statement.
blk: {
  for (;;) {
    continue blk;
  }
}
