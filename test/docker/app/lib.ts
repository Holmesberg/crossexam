import net from 'node:net';

export type Attempt = { reached: boolean; code: string };

// Try one TCP connection and say how it ended. Never throws.
export function attempt(host: string, port: number, timeoutMs = 4000): Promise<Attempt> {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    const finish = (reached: boolean, code: string) => {
      socket.destroy();
      resolve({ reached, code });
    };
    socket.setTimeout(timeoutMs, () => finish(false, 'TIMEOUT'));
    socket.once('connect', () => finish(true, 'CONNECTED'));
    socket.once('error', (error: NodeJS.ErrnoException) => finish(false, error.code ?? 'ERROR'));
  });
}

export const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XW1sAAAAASUVORK5CYII=',
  'base64',
);
