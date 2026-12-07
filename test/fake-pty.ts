import type { AgentAdapter, Pty, PtySpawn } from "../src/sessions.ts";

/** A PTY that echoes its input back as `echo:<input>` and exits when told to. */
export class FakePty implements Pty {
  written: string[] = [];
  private readonly listeners: ((data: string) => void)[] = [];
  private readonly exits: ((code: number) => void)[] = [];

  constructor(readonly spawn: PtySpawn) {}

  write(data: string): void {
    this.written.push(data);
    this.emit(`echo:${data}`);
  }
  resize(): void {}
  onData(listener: (data: string) => void): void {
    this.listeners.push(listener);
  }
  onExit(listener: (code: number) => void): void {
    this.exits.push(listener);
  }
  emit(data: string): void {
    for (const listener of this.listeners) listener(data);
  }
  exit(code: number): void {
    for (const listener of this.exits) listener(code);
  }
  kill(): void {
    this.exit(129);
  }
}

export class FakeAdapter implements AgentAdapter {
  ptys: FakePty[] = [];
  spawn(spawn: PtySpawn): Pty {
    const pty = new FakePty(spawn);
    this.ptys.push(pty);
    queueMicrotask(() => pty.emit("welcome\r\n"));
    return pty;
  }
}
