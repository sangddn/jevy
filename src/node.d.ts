// Only the Node I/O used by the CLI and fixtures. The library itself uses Web APIs.
declare module "node:fs/promises" {
  export function readFile(path: string | URL, encoding: "utf8"): Promise<string>;
  export function writeFile(path: string | URL, data: string): Promise<void>;
}

declare module "node:process" {
  const process: { argv: string[]; env: Record<string, string | undefined>; exitCode?: number | string; stdout: { write(text: string): boolean } };
  export default process;
}
