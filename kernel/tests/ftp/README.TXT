Welcome to the TypeScriptOS test FTP site.

This is what the repository's `make serve-ftp` serves to the guest: a copy
of kernel/tests/ftp/. The guest is on tap0 (make tap, then make run
NET=tap). From the Terminal:

    ftp 10.0.3.1

and log in as anonymous, with any password.

  README.TXT              this file (CR LF lines, as a DOS text file's)
  pub/hello.txt           a line of text
  pub/lorem.txt           a few KB of text: ascii, then hash, then get
  pub/random.bin          256 KB of random bytes, made when the server
                          starts: bin, hash, get, and compare its size
  pub/docs/modes.txt      what ascii and binary mode do to a file
  incoming/               put and mput land here
