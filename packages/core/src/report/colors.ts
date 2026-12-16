export interface Colors {
  readonly bold: (s: string) => string;
  readonly dim: (s: string) => string;
  readonly red: (s: string) => string;
  readonly yellow: (s: string) => string;
  readonly cyan: (s: string) => string;
  readonly green: (s: string) => string;
  readonly inverseRed: (s: string) => string;
}

const wrap = (open: number, close: number) => (s: string) => `\u001b[${open}m${s}\u001b[${close}m`;

const ansi: Colors = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  red: wrap(31, 39),
  yellow: wrap(33, 39),
  cyan: wrap(36, 39),
  green: wrap(32, 39),
  inverseRed: (s) => `\u001b[1;41;97m${s}\u001b[0m`,
};

const plain: Colors = {
  bold: (s) => s,
  dim: (s) => s,
  red: (s) => s,
  yellow: (s) => s,
  cyan: (s) => s,
  green: (s) => s,
  inverseRed: (s) => s,
};

/** Colour when writing to a TTY, unless NO_COLOR is set; FORCE_COLOR forces it on. */
export function colorsFor(stream: { isTTY?: boolean } = process.stdout): Colors {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== '') return plain;
  if (process.env.FORCE_COLOR !== undefined && process.env.FORCE_COLOR !== '0') return ansi;
  return stream.isTTY === true ? ansi : plain;
}

export function getColors(enabled: boolean): Colors {
  return enabled ? ansi : plain;
}
