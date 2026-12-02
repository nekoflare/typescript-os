// Error numbers (abi.ts's), as what system calls throw: one object each, so
// throwing one costs no allocation.
import { ERRNO } from "./abi";

export const {
  EPERM,
  ENOENT,
  ESRCH,
  EINTR,
  EIO,
  ENXIO,
  E2BIG,
  ENOEXEC,
  EBADF,
  ECHILD,
  EAGAIN,
  ENOMEM,
  EACCES,
  EFAULT,
  ENOTBLK,
  EBUSY,
  EEXIST,
  EXDEV,
  ENODEV,
  ENOTDIR,
  EISDIR,
  EINVAL,
  ENFILE,
  EMFILE,
  ENOTTY,
  ETXTBSY,
  EFBIG,
  ENOSPC,
  ESPIPE,
  EROFS,
  EMLINK,
  EPIPE,
  EDOM,
  ERANGE,
  EADDRINUSE,
  EADDRNOTAVAIL,
  EAFNOSUPPORT,
  EALREADY,
  EBADMSG,
  ECANCELED,
  ECONNABORTED,
  ECONNREFUSED,
  ECONNRESET,
  EDEADLK,
  EDESTADDRREQ,
  EDQUOT,
  EHOSTUNREACH,
  EIDRM,
  EILSEQ,
  EINPROGRESS,
  EISCONN,
  ELOOP,
  EMSGSIZE,
  EMULTIHOP,
  ENAMETOOLONG,
  ENETDOWN,
  ENETRESET,
  ENETUNREACH,
  ENOBUFS,
  ENOLCK,
  ENOLINK,
  ENOMSG,
  ENOPROTOOPT,
  ENOSYS,
  ENOTCONN,
  ENOTEMPTY,
  ENOTRECOVERABLE,
  ENOTSOCK,
  ENOTSUP,
  EOPNOTSUPP,
  EOVERFLOW,
  EOWNERDEAD,
  EPROTO,
  EPROTONOSUPPORT,
  EPROTOTYPE,
  ESOCKTNOSUPPORT,
  ESTALE,
  ETIMEDOUT,
  EHOSTDOWN,
  EPFNOSUPPORT,
  EREMOTE,
  ESHUTDOWN,
  ETOOMANYREFS,
  EUSERS,
  ENODATA,
  ENOSTR,
  ENOSR,
  ETIME,
} = ERRNO;

export class SysError {
  constructor(readonly errno: number) {}
  toString(): string {
    return `${Object.entries(ERRNO).find(([, n]) => n === this.errno)?.[0] ?? "error"} (${this.errno})`;
  }
}

const errors: SysError[] = [];
for (let i = 0; i < 128; i++) errors.push(new SysError(i));

/** Ends the system call with an error. */
export function fail(errno: number): never {
  throw errors[errno];
}
