// error 4:5: `continue` label `blk` does not name an enclosing loop
blk: {
  for (;;) {
    continue blk;
  }
}
