declare module "tar-stream" {
  import type { Readable, Writable } from "node:stream";
  export interface Headers { name: string; type?: string; size?: number; mode?: number; linkname?: string; mtime?: Date; }
  export interface Pack extends Readable {
    entry(header: Headers, callback?: (error?: Error | null) => void): Writable;
    entry(header: Headers, buffer: Buffer, callback?: (error?: Error | null) => void): Writable;
    finalize(): void;
  }
  export interface Extract extends Writable {
    on(event: "entry", listener: (header: Headers, stream: Readable, next: (error?: Error) => void) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
  }
  export function pack(): Pack;
  export function extract(): Extract;
}
