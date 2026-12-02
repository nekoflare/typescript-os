// What was cut or copied of files, in any Files window or on the desktop: pasted somewhere, it's copied or moved there.
export type FileClipboard = { paths: string[]; cut: boolean };

export const fileClipboard: { current: FileClipboard | null } = {
  current: null,
};
