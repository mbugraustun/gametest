const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// ─── Game State ───────────────────────────────────────────────
const rooms = new Map();

// ─── Helpers ──────────────────────────────────────────────────
function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code = '';
  for (let i = 0; i < 4; i++) code += chars[Math.floor(Math.random() * chars.length)];
  return rooms.has(code) ? generateCode() : code;
}

function assignRoles(players) {
  const numDouble = Math.max(1, Math.floor(players.length / 3));
  const indices = players.map((_, i) => i).sort(() => Math.random() - 0.5);
  players.forEach((p, i) => { p.role = 'SERVICE'; p.originalRole = 'SERVICE'; });
  for (let i = 0; i < numDouble; i++) {
    players[indices[i]].role = 'DOUBLE';
    players[indices[i]].originalRole = 'DOUBLE';
  }
}

// ─── Event Templates ─────────────────────────────────────────
const EVENT_TEMPLATES = [
  {
    type: 'intel',
    title: 'CLASSIFIED INTEL',
    icon: '🔍',
    generate(player, others, room) {
      const target = others[Math.floor(Math.random() * others.length)];
      const roleLabel = target.role === 'SERVICE' ? 'Service Agent' : 'Double Agent';
      const cls = target.role === 'SERVICE' ? 'cyan' : 'pink';
      return {
        description: `Your sources confirm that <span class="hl ${cls}">${target.name}</span> is a <span class="hl ${cls}">${roleLabel}</span>.`,
        targetId: target.id
      };
    }
  },
  {
    type: 'disinfo',
    title: 'INTERCEPTED SIGNAL',
    icon: '📡',
    generate(player, others, room) {
      const target = others[Math.floor(Math.random() * others.length)];
      const truthful = Math.random() > 0.45;
      const shownRole = truthful ? target.role : (target.role === 'SERVICE' ? 'DOUBLE' : 'SERVICE');
      const roleLabel = shownRole === 'SERVICE' ? 'Service Agent' : 'Double Agent';
      const cls = shownRole === 'SERVICE' ? 'cyan' : 'pink';
      return {
        description: `An intercepted transmission suggests <span class="hl ${cls}">${target.name}</span> is a <span class="hl ${cls}">${roleLabel}</span>. But can you trust this source?`,
        targetId: target.id
      };
    }
  },
  {
    type: 'swap',
    title: 'IDENTITY COMPROMISED',
    icon: '🔄',
    generate(player, others, room) {
      const target = others[Math.floor(Math.random() * others.length)];
      const temp = player.role;
      player.role = target.role;
      target.role = temp;
      const roleLabel = player.role === 'SERVICE' ? 'Service Agent' : 'Double Agent';
      const cls = player.role === 'SERVICE' ? 'cyan' : 'pink';
      return {
        description: `Critical breach! Your identity has been swapped with <span class="hl amber">${target.name}</span>. You are now a <span class="hl ${cls}">${roleLabel}</span>.`,
        targetId: target.id,
        swapTarget: target.id
      };
    }
  },
  {
    type: 'count',
    title: 'FIELD REPORT',
    icon: '📊',
    generate(player, others, room) {
      const n = room.players.filter(p => p.role === 'DOUBLE').length;
      return {
        description: `Field intelligence confirms there are currently <span class="hl amber">${n}</span> Double Agent(s) among all players.`
      };
    }
  },
  {
    type: 'expose',
    title: 'COVER BLOWN',
    icon: '⚠️',
    generate(player, others, room) {
      const target = others[Math.floor(Math.random() * others.length)];
      const roleLabel = player.role === 'SERVICE' ? 'Service Agent' : 'Double Agent';
      const cls = player.role === 'SERVICE' ? 'cyan' : 'pink';
      return {
        description: `Warning: <span class="hl amber">${target.name}</span> has obtained classified intel about YOUR allegiance. They now know you are a <span class="hl ${cls}">${roleLabel}</span>.`,
        targetId: target.id,
        exposeToTarget: true,
        exposedRole: player.role,
        exposedName: player.name
      };
    }
  },
  {
    type: 'flip',
    title: 'TURNED AGENT',
    icon: '🕵️',
    generate(player, others, room) {
      player.role = player.role === 'SERVICE' ? 'DOUBLE' : 'SERVICE';
      const roleLabel = player.role === 'SERVICE' ? 'Service Agent' : 'Double Agent';
      const cls = player.role === 'SERVICE' ? 'cyan' : 'pink';
      return {
        description: `You've been turned! You are now a <span class="hl ${cls}">${roleLabel}</span>. Adjust your strategy accordingly.`
      };
    }
  }
];

function generateEvent(room, round) {
  let pool = room.players.filter(p => !room.eventReceivers.includes(p.id));
  if (pool.length === 0) pool = [...room.players];

  const recipient = pool[Math.floor(Math.random() * pool.length)];
  room.eventReceivers.push(recipient.id);

  const others = room.players.filter(p => p.id !== recipient.id);
  const template = EVENT_TEMPLATES[Math.floor(Math.random() * EVENT_TEMPLATES.length)];
  const data = template.generate(recipient, others, room);

  return {
    recipientId: recipient.id,
    recipientName: recipient.name,
    type: template.type,
    title: template.title,
    icon: template.icon,
    round,
    ...data
  };
}

// ─── Socket.io ────────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log(`+ ${socket.id}`);

  // ── Create Room ──
  socket.on('create-room', (playerName) => {
    const code = generateCode();
    const room = {
      code,
      hostId: socket.id,
      players: [{ id: socket.id, name: playerName, role: null, originalRole: null }],
      state: 'lobby',
      round: 0,
      events: [],
      eventReceivers: [],
      votes: {},
      readyPlayers: new Set(),
      currentEvent: null
    };
    rooms.set(code, room);
    socket.join(code);
    socket.roomCode = code;
    socket.playerName = playerName;
    socket.emit('room-created', {
      code,
      players: room.players.map(p => ({ id: p.id, name: p.name })),
      hostId: room.hostId
    });
  });

  // ── Join Room ──
  socket.on('join-room', ({ code, name }) => {
    const room = rooms.get(code.toUpperCase());
    if (!room) return socket.emit('error-msg', 'Room not found. Check the code and try again.');
    if (room.state !== 'lobby') return socket.emit('error-msg', 'Game already in progress.');
    if (room.players.length >= 10) return socket.emit('error-msg', 'Room is full (max 10).');
    if (room.players.find(p => p.name.toLowerCase() === name.toLowerCase()))
      return socket.emit('error-msg', 'That codename is taken. Choose another.');

    room.players.push({ id: socket.id, name, role: null, originalRole: null });
    socket.join(room.code);
    socket.roomCode = room.code;
    socket.playerName = name;

    const list = room.players.map(p => ({ id: p.id, name: p.name }));
    socket.emit('room-joined', { code: room.code, players: list, hostId: room.hostId });
    io.to(room.code).emit('lobby-update', { players: list, hostId: room.hostId });
  });

  // ── Start Game ──
  socket.on('start-game', () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.hostId !== socket.id) return;
    if (room.players.length < 3) return socket.emit('error-msg', 'Need at least 3 agents to begin.');

    room.state = 'role-reveal';
    room.round = 0;
    room.events = [];
    room.eventReceivers = [];
    room.votes = {};
    room.readyPlayers = new Set();
    assignRoles(room.players);

    room.players.forEach(p => {
      io.to(p.id).emit('game-started', {
        role: p.role,
        totalPlayers: room.players.length,
        doubleCount: room.players.filter(x => x.role === 'DOUBLE').length
      });
    });
  });

  // ── Ready for next round ──
  socket.on('ready-for-round', () => {
    const room = rooms.get(socket.roomCode);
    if (!room) return;

    room.readyPlayers.add(socket.id);
    io.to(room.code).emit('ready-count', {
      ready: room.readyPlayers.size,
      total: room.players.length
    });

    if (room.readyPlayers.size >= room.players.length) {
      room.readyPlayers.clear();
      room.round++;

      if (room.round <= 3) {
        room.state = 'event';
        const event = generateEvent(room, room.round);
        room.currentEvent = event;
        room.events.push(event);

        room.players.forEach(p => {
          if (p.id === event.recipientId) {
            io.to(p.id).emit('event-card', {
              round: room.round,
              isRecipient: true,
              title: event.title,
              icon: event.icon,
              description: event.description,
              type: event.type
            });
          } else {
            io.to(p.id).emit('event-card', {
              round: room.round,
              isRecipient: false,
              recipientName: event.recipientName,
              icon: event.icon,
              type: event.type
            });
          }
        });

        // Handle expose event: send bonus intel to the target
        if (event.exposeToTarget && event.targetId) {
          const targetPlayer = room.players.find(p => p.id === event.targetId);
          if (targetPlayer) {
            const cls = event.exposedRole === 'SERVICE' ? 'cyan' : 'pink';
            const label = event.exposedRole === 'SERVICE' ? 'Service Agent' : 'Double Agent';
            io.to(event.targetId).emit('bonus-intel', {
              message: `Bonus intel: <span class="hl ${cls}">${event.exposedName}</span> is a <span class="hl ${cls}">${label}</span>.`
            });
          }
        }

        // Notify swap targets of their new role
        if (event.swapTarget) {
          const swapPlayer = room.players.find(p => p.id === event.swapTarget);
          if (swapPlayer) {
            const cls = swapPlayer.role === 'SERVICE' ? 'cyan' : 'pink';
            const label = swapPlayer.role === 'SERVICE' ? 'Service Agent' : 'Double Agent';
            io.to(event.swapTarget).emit('bonus-intel', {
              message: `Something feels different... You are now a <span class="hl ${cls}">${label}</span>.`
            });
          }
        }
      } else {
        room.state = 'voting';
        room.votes = {};
        io.to(room.code).emit('voting-phase', {
          players: room.players.map(p => ({ id: p.id, name: p.name }))
        });
      }
    }
  });

  // ── Submit Vote ──
  socket.on('submit-vote', (targetId) => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.state !== 'voting') return;
    if (room.votes[socket.id]) return; // already voted

    room.votes[socket.id] = targetId;
    io.to(room.code).emit('vote-update', {
      totalVotes: Object.keys(room.votes).length,
      totalPlayers: room.players.length
    });

    if (Object.keys(room.votes).length >= room.players.length) {
      const tally = {};
      Object.values(room.votes).forEach(v => { tally[v] = (tally[v] || 0) + 1; });

      let maxVotes = 0;
      let eliminatedId = null;
      Object.entries(tally).forEach(([id, count]) => {
        if (count > maxVotes) { maxVotes = count; eliminatedId = id; }
      });

      const eliminated = room.players.find(p => p.id === eliminatedId);
      const serviceWins = eliminated.role === 'DOUBLE';
      room.state = 'results';

      io.to(room.code).emit('game-results', {
        eliminated: { id: eliminated.id, name: eliminated.name, role: eliminated.role },
        winner: serviceWins ? 'SERVICE' : 'DOUBLE',
        players: room.players.map(p => ({
          id: p.id,
          name: p.name,
          role: p.role,
          originalRole: p.originalRole,
          votes: Object.values(room.votes).filter(v => v === p.id).length
        })),
        voteMap: room.votes
      });
    }
  });

  // ── Play Again ──
  socket.on('play-again', () => {
    const room = rooms.get(socket.roomCode);
    if (!room || room.hostId !== socket.id) return;

    room.state = 'lobby';
    room.round = 0;
    room.events = [];
    room.eventReceivers = [];
    room.votes = {};
    room.currentEvent = null;
    room.readyPlayers = new Set();
    room.players.forEach(p => { p.role = null; p.originalRole = null; });

    io.to(room.code).emit('back-to-lobby', {
      players: room.players.map(p => ({ id: p.id, name: p.name })),
      hostId: room.hostId
    });
  });

  // ── Disconnect ──
  socket.on('disconnect', () => {
    console.log(`- ${socket.id}`);
    if (!socket.roomCode) return;
    const room = rooms.get(socket.roomCode);
    if (!room) return;

    room.players = room.players.filter(p => p.id !== socket.id);
    room.readyPlayers.delete(socket.id);

    if (room.players.length === 0) { rooms.delete(socket.roomCode); return; }

    if (room.hostId === socket.id) room.hostId = room.players[0].id;

    const list = room.players.map(p => ({ id: p.id, name: p.name }));
    io.to(room.code).emit('lobby-update', { players: list, hostId: room.hostId });
    io.to(room.code).emit('player-left', { name: socket.playerName });
  });
});

// ─── Start ────────────────────────────────────────────────────
if (!process.env.VERCEL) {
  const PORT = process.env.PORT || 3000;
  server.listen(PORT, () => {
    console.log(`\n  ╔══════════════════════════════════════╗`);
    console.log(`  ║   TRIPLE AGENT — Server Online       ║`);
    console.log(`  ║   http://localhost:${PORT}              ║`);
    console.log(`  ╚══════════════════════════════════════╝\n`);
  });
}

module.exports = app;


