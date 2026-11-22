import net from 'node:net';

// Prisma Studio binds 127.0.0.1 inside the container, so a published port cannot
// reach it. This proxy listens on all interfaces and forwards to that loopback port.
const listenPort = Number(process.env.STUDIO_PROXY_PORT ?? 5556);
const targetPort = Number(process.env.STUDIO_PORT ?? 5555);

const server = net.createServer((client) => {
  const upstream = net.connect(targetPort, '127.0.0.1');
  client.pipe(upstream);
  upstream.pipe(client);
  const close = () => { client.destroy(); upstream.destroy(); };
  client.on('error', close);
  upstream.on('error', close);
  client.on('close', close);
  upstream.on('close', close);
});

server.on('error', (error) => {
  console.error(`studio proxy failed on ${listenPort}: ${error.message}`);
  process.exit(1);
});

server.listen(listenPort, '0.0.0.0', () => {
  console.log(`studio proxy listening on 0.0.0.0:${listenPort} -> 127.0.0.1:${targetPort}`);
});
