// Git's tar archives use ustar headers, a global PAX commit comment, and
// per-entry PAX headers for paths too long for ustar. Read only that format.
const blockSize = 512;
const zeroBlock = Buffer.alloc(blockSize);

function malformed(): never {
  throw new Error("Invalid Git tar archive");
}

function field(header: Buffer, start: number, length: number): string {
  const bytes = header.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return bytes.toString("utf8", 0, end < 0 ? length : end);
}

function octal(header: Buffer, start: number, length: number): number {
  const digits = header.toString("latin1", start, start + length).trimStart();
  if (!/^[0-7]+[\0 ]*$/.test(digits)) malformed();
  return Number.parseInt(digits, 8);
}

// The length includes the decimal length field, space, key=value and newline.
function paxPath(bytes: Buffer, global: boolean): string | undefined {
  if (bytes.length > 64 * 1024) malformed();
  let path: string | undefined;
  for (let at = 0; at < bytes.length; ) {
    const space = bytes.indexOf(0x20, at);
    if (space <= at || space - at > 5) malformed();
    const digits = bytes.toString("latin1", at, space);
    if (!/^[1-9][0-9]*$/.test(digits)) malformed();
    const end = at + Number(digits);
    if (end <= space + 3 || end > bytes.length || bytes[end - 1] !== 0x0a) malformed();
    const record = bytes.toString("utf8", space + 1, end - 1);
    const equals = record.indexOf("=");
    if (equals <= 0) malformed();
    switch (record.slice(0, equals)) {
      case "path":
        if (global || path !== undefined) malformed();
        path = record.slice(equals + 1);
        break;
      case "comment":
      case "mtime":
      case "linkpath": // Link entries are never installed.
        break;
      default:
        malformed();
    }
    at = end;
  }
  return path;
}

export function* readTar(tar: Buffer) {
  if (tar.length % blockSize !== 0) malformed();
  let pendingHeader = false;
  let pathOverride: string | undefined;
  let count = 0;
  for (let at = 0; at < tar.length; ) {
    const header = tar.subarray(at, at + blockSize);
    if (header.equals(zeroBlock)) {
      if (
        pendingHeader ||
        tar.length - at < 2 * blockSize ||
        !tar.subarray(at).every((b) => b === 0)
      )
        malformed();
      return;
    }
    if (++count > 4096 || field(header, 257, 6) !== "ustar") malformed();
    // The eight checksum bytes are spaces for purposes of the header sum.
    let checksum = 8 * 0x20;
    for (let i = 0; i < header.length; i++) {
      if (i < 148 || i >= 156) checksum += header.readUInt8(i);
    }
    if (octal(header, 148, 8) !== checksum) malformed();
    const size = octal(header, 124, 12);
    const start = at + blockSize;
    at = start + Math.ceil(size / blockSize) * blockSize;
    if (at > tar.length) malformed();
    const bytes = tar.subarray(start, start + size);
    const type = field(header, 156, 1);
    if (type === "g" || type === "x") {
      if (pendingHeader) malformed();
      pathOverride = paxPath(bytes, type === "g");
      pendingHeader = type === "x";
      continue;
    }
    // Git emits regular files, directories and symbolic links. A link outside
    // the skills tree can be skipped; a link inside it is rejected by the caller.
    if (!["", "0", "5", "2"].includes(type) || (type !== "0" && type !== "" && size !== 0))
      malformed();
    const prefix = field(header, 345, 155);
    const name = field(header, 0, 100);
    const path = pathOverride ?? (prefix ? `${prefix}/${name}` : name);
    pendingHeader = false;
    pathOverride = undefined;
    const directory = type === "5";
    yield { path, directory, symlink: type === "2", bytes };
  }
  malformed(); // No end marker.
}
