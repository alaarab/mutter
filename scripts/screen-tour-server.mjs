import tls from 'node:tls';
import { startFakeServer } from '../web/test/fake-server.mjs';
import { authenticateMessage, pingMessage, textMessage, userStateMessage } from '../web/src/mumble.js';

const tourUserPrefix = 'Tour';
const rootChannelId = 0;
const peers = [
  { name: 'Avery', channelId: rootChannelId, selfMute: false },
  { name: 'Jun', channelId: 1, selfMute: false },
  { name: 'Sam', channelId: 3, selfMute: true },
];
const greetings = [
  { from: 'Avery', html: 'Hey, welcome in! Voice is working on my side.' },
  { from: 'Jun', html: 'Hopping into <b>Lounge</b> for a bit, come say hi.' },
  { from: 'Avery', html: 'Notes from today are at <a href="https://example.com/notes">example.com/notes</a>' },
];

const port = Number(process.argv[2] ?? 64740);
const server = await startFakeServer({ port });
server.tls.on('connection', (socket) => {
  console.log(`tcp connection from port ${socket.remotePort}`);
});
server.tls.on('secureConnection', (socket) => {
  console.log(`tls handshake finished for port ${socket.remotePort}`);
});
server.tls.on('tlsClientError', (error, socket) => {
  console.log(`tls handshake failed for port ${socket?.remotePort}: ${error.message}`);
});
const sockets = new Map();

function connectPeer(peer) {
  return new Promise((resolve) => {
    const socket = tls.connect({ host: '127.0.0.1', port, rejectUnauthorized: false }, () => {
      socket.write(authenticateMessage({ username: peer.name }));
      setTimeout(() => {
        socket.write(userStateMessage({ channelId: peer.channelId, selfMute: peer.selfMute }));
        resolve();
      }, 300);
    });
    socket.on('data', () => {});
    socket.on('error', () => {});
    setInterval(() => socket.write(pingMessage(Date.now() * 1000)), 10_000);
    sockets.set(peer.name, socket);
  });
}

for (const peer of peers) {
  await connectPeer(peer);
}

server.on('connect', ({ name }) => {
  if (!name.startsWith(tourUserPrefix)) return;
  greetings.forEach((greeting, index) => {
    setTimeout(() => {
      sockets.get(greeting.from).write(textMessage({ actor: 0, html: greeting.html, channelIds: [rootChannelId] }));
    }, 2000 + index * 700);
  });
});

console.log(`screen tour server ready on 127.0.0.1:${port} with ${peers.length} peers`);
