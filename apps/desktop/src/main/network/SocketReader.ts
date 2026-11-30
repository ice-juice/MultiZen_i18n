import type { Socket } from "node:net";

/** Bounded handshake reader. Detach restores unread bytes without dropping a TLS record. */
export class SocketReader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private error: Error | undefined;
  private waiting: { size: number; resolve: (data: Buffer) => void; reject: (error: Error) => void } | undefined;
  private readonly data = (chunk: Buffer): void => {
    if (this.buffer.length + chunk.length > 1024 * 1024) {
      this.error = new Error("Handshake buffer limit"); this.socket.destroy(); this.pump(); return;
    }
    this.buffer = Buffer.concat([this.buffer, chunk]); this.pump();
  };
  private readonly close = (): void => { this.ended = true; this.pump(); };
  private readonly failed = (error: Error): void => { this.error = error; this.pump(); };

  constructor(private readonly socket: Socket) {
    socket.on("data", this.data); socket.on("end", this.close); socket.on("close", this.close); socket.on("error", this.failed);
    socket.resume();
  }
  read(size: number): Promise<Buffer> {
    if (!Number.isInteger(size) || size < 0 || size > 65536) return Promise.reject(new Error("Invalid handshake size"));
    if (this.waiting) return Promise.reject(new Error("Concurrent handshake read"));
    return new Promise((resolve, reject) => { this.waiting = { size, resolve, reject }; this.pump(); });
  }
  async httpHeaders(): Promise<string> {
    const bytes: number[] = [];
    while (bytes.length < 65536) {
      bytes.push((await this.read(1))[0]!);
      const n = bytes.length;
      if (n >= 4 && bytes[n - 4] === 13 && bytes[n - 3] === 10 && bytes[n - 2] === 13 && bytes[n - 1] === 10) return Buffer.from(bytes).toString("latin1");
    }
    throw new Error("HTTP proxy header limit");
  }
  detach(): void {
    this.socket.pause();
    this.socket.off("data", this.data); this.socket.off("end", this.close); this.socket.off("close", this.close); this.socket.off("error", this.failed);
    if (this.buffer.length) { this.socket.unshift(this.buffer); this.buffer = Buffer.alloc(0); }
  }
  private pump(): void {
    const pending = this.waiting;
    if (!pending) return;
    if (this.buffer.length >= pending.size) {
      const data = this.buffer.subarray(0, pending.size); this.buffer = this.buffer.subarray(pending.size);
      this.waiting = undefined; pending.resolve(data);
    } else if (this.error || this.ended) {
      this.waiting = undefined; pending.reject(this.error ?? new Error("Socket closed during handshake"));
    }
  }
}
