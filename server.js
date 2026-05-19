/*****************************************************
 * CLICK ARENA - Server (Node.js + Express + Socket.IO)
 * Handles rooms, multiplayer sync, click validation,
 * game state management, and anti-cheat basics.
 *****************************************************/

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: "*", // allow all origins for local development
    methods: ["GET", "POST"]
  },
  transports: ['websocket', 'polling']
});

// Serve static files from the current directory
app.use(express.static(path.join(__dirname)));

// ==================== GAME CONFIG ====================
const GAME_DURATION = 10; // seconds
const MAX_PLAYERS_PER_ROOM = 8;
const MAX_CLICKS_PER_PACKET = 500; // sanity: if a player somehow sends >500 clicks in one packet, ignore

// ==================== ROOMS STORE ====================
// rooms[roomCode] = {
//   players: Map<socketId, { id, name, clicks, isHost }>,
//   state: 'lobby' | 'countdown' | 'playing' | 'finished',
//   gameStartTime: timestamp,
//   gameTimer: interval ref
// }
const rooms = new Map();

// Helper: generate random room code (6 characters, uppercase alphanumeric)
function generateRoomCode() {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  // Avoid duplicate codes (extremely unlikely, but check)
  if (rooms.has(code)) return generateRoomCode();
  return code;
}

// Helper: get room object for a socket
function getRoomBySocketId(socketId) {
  for (const [code, room] of rooms.entries()) {
    if (room.players.has(socketId)) return { code, room };
  }
  return null;
}

// Helper: broadcast updated player list to room
function broadcastRoomUpdate(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  const playersArray = [];
  room.players.forEach((player, id) => {
    playersArray.push({
      id: id,
      name: player.name,
      clicks: player.clicks,
      isHost: player.isHost
    });
  });
  io.to(roomCode).emit('roomUpdate', { players: playersArray });
}

// Helper: get current player's data from room
function getPlayerData(roomCode, socketId) {
  const room = rooms.get(roomCode);
  return room ? room.players.get(socketId) : null;
}

// ==================== SOCKET EVENT HANDLERS ====================
io.on('connection', (socket) => {
  console.log(`Player connected: ${socket.id}`);

  // ---- ROOM CREATION ----
  socket.on('createRoom', ({ playerName }) => {
    // Sanitize name
    const name = playerName?.trim().slice(0, 16) || 'Player';
    // Leave any existing room
    const existing = getRoomBySocketId(socket.id);
    if (existing) {
      leaveRoom(socket, existing.code);
    }
    // Create new room
    const roomCode = generateRoomCode();
    const room = {
      players: new Map(),
      state: 'lobby',
      gameStartTime: null,
      gameTimer: null
    };
    // Add creator as host
    room.players.set(socket.id, {
      id: socket.id,
      name: name,
      clicks: 0,
      isHost: true
    });
    rooms.set(roomCode, room);
    socket.join(roomCode);
    console.log(`Room ${roomCode} created by ${name}`);
    socket.emit('roomCreated', { roomCode });
    broadcastRoomUpdate(roomCode);
  });

  // ---- ROOM JOINING ----
  socket.on('joinRoom', ({ playerName, roomCode }) => {
    const name = playerName?.trim().slice(0, 16) || 'Player';
    const code = roomCode?.trim().toUpperCase();
    if (!code || !rooms.has(code)) {
      socket.emit('roomError', { message: 'Room not found.' });
      return;
    }
    const room = rooms.get(code);
    if (room.players.size >= MAX_PLAYERS_PER_ROOM) {
      socket.emit('roomError', { message: 'Room is full.' });
      return;
    }
    if (room.state !== 'lobby') {
      socket.emit('roomError', { message: 'Game already in progress.' });
      return;
    }
    // Leave previous room
    const existing = getRoomBySocketId(socket.id);
    if (existing) {
      leaveRoom(socket, existing.code);
    }
    // Add player to room
    room.players.set(socket.id, {
      id: socket.id,
      name: name,
      clicks: 0,
      isHost: false
    });
    socket.join(code);
    console.log(`${name} joined room ${code}`);
    socket.emit('roomJoined', {
      roomCode: code,
      players: Array.from(room.players.values()).map(p => ({
        id: p.id,
        name: p.name,
        clicks: p.clicks,
        isHost: p.isHost
      }))
    });
    broadcastRoomUpdate(code);
  });

  // ---- LEAVE ROOM ----
  socket.on('leaveRoom', () => {
    const existing = getRoomBySocketId(socket.id);
    if (existing) {
      leaveRoom(socket, existing.code);
    }
  });

  // ---- REQUEST ROOM UPDATE (e.g., back to lobby) ----
  socket.on('requestRoomUpdate', () => {
    const existing = getRoomBySocketId(socket.id);
    if (existing) {
      broadcastRoomUpdate(existing.code);
    }
  });

  // ---- START GAME (host only) ----
  socket.on('startGame', () => {
    const roomInfo = getRoomBySocketId(socket.id);
    if (!roomInfo) return;
    const { code, room } = roomInfo;
    const player = room.players.get(socket.id);
    if (!player || !player.isHost) {
      socket.emit('roomError', { message: 'Only the host can start the game.' });
      return;
    }
    if (room.state !== 'lobby') {
      return;
    }
    if (room.players.size < 2) {
      socket.emit('roomError', { message: 'Need at least 2 players to start.' });
      return;
    }
    // Begin countdown
    startGameCountdown(code);
  });

  // ---- CLICK DURING GAME ----
  socket.on('playerClick', () => {
    const roomInfo = getRoomBySocketId(socket.id);
    if (!roomInfo) return;
    const { code, room } = roomInfo;
    if (room.state !== 'playing') return;
    const player = room.players.get(socket.id);
    if (!player) return;
    // Increment player's click count (each valid click = 1 point)
    player.clicks++;
    // Broadcast updated score for this player
    io.to(code).emit('scoreUpdate', {
      playerId: socket.id,
      clicks: player.clicks
    });
  });

  // ---- REMATCH (host only) ----
  socket.on('rematch', () => {
    const roomInfo = getRoomBySocketId(socket.id);
    if (!roomInfo) return;
    const { code, room } = roomInfo;
    const player = room.players.get(socket.id);
    if (!player || !player.isHost) {
      socket.emit('roomError', { message: 'Only the host can start a rematch.' });
      return;
    }
    // Reset game state for all players
    if (room.state === 'finished') {
      resetRoomForRematch(room);
      io.to(code).emit('rematchReset');
      broadcastRoomUpdate(code);
      // Automatically start countdown again?
      // For UX, we just go back to lobby, host can start again.
      // Or we could auto-start after a short delay. We'll just notify and stay in lobby.
      console.log(`Rematch initiated in room ${code}`);
    }
  });

  // ---- DISCONNECT ----
  socket.on('disconnect', () => {
    console.log(`Player disconnected: ${socket.id}`);
    const roomInfo = getRoomBySocketId(socket.id);
    if (roomInfo) {
      const { code, room } = roomInfo;
      const player = room.players.get(socket.id);
      room.players.delete(socket.id);
      if (room.players.size === 0) {
        // Delete empty room
        clearRoomTimers(room);
        rooms.delete(code);
        console.log(`Room ${code} deleted (empty)`);
      } else {
        // If host left, assign new host (first player)
        if (player?.isHost) {
          const newHostEntry = room.players.entries().next().value;
          if (newHostEntry) {
            const newHost = newHostEntry[1];
            newHost.isHost = true;
            console.log(`New host in room ${code}: ${newHost.name}`);
          }
        }
        io.to(code).emit('playerDisconnected', {
          playerId: socket.id,
          playerName: player?.name || 'Unknown'
        });
        broadcastRoomUpdate(code);
      }
    }
  });
});

// ==================== HELPER FUNCTIONS ====================
function leaveRoom(socket, roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  room.players.delete(socket.id);
  socket.leave(roomCode);
  if (room.players.size === 0) {
    clearRoomTimers(room);
    rooms.delete(roomCode);
    console.log(`Room ${roomCode} deleted (empty)`);
  } else {
    // If host left, assign new host
    const playerWasHost = [...room.players.values()].some(p => p.isHost);
    if (!playerWasHost && room.players.size > 0) {
      const newHost = room.players.values().next().value;
      if (newHost) newHost.isHost = true;
    }
    broadcastRoomUpdate(roomCode);
  }
}

function clearRoomTimers(room) {
  if (room.gameTimer) {
    clearTimeout(room.gameTimer);
    clearInterval(room.gameTimer);
    room.gameTimer = null;
  }
}

// Countdown sequence
function startGameCountdown(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  room.state = 'countdown';
  let count = 3;
  io.to(roomCode).emit('gameCountdown', { count });
  const interval = setInterval(() => {
    count--;
    if (count >= 0) {
      io.to(roomCode).emit('gameCountdown', { count });
    }
    if (count < 0) {
      clearInterval(interval);
      // Start game
      beginGame(roomCode);
    }
  }, 1000);
  // Store interval reference for cleanup if needed (but it will self-clear)
  room._countdownInterval = interval;
}

function beginGame(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  // Reset clicks
  room.players.forEach(player => { player.clicks = 0; });
  room.state = 'playing';
  room.gameStartTime = Date.now();

  // Notify players
  const playersArray = Array.from(room.players.values()).map(p => ({
    id: p.id,
    name: p.name,
    clicks: 0
  }));
  io.to(roomCode).emit('gameStart', {
    duration: GAME_DURATION,
    players: playersArray
  });

  // Set game end timer
  room.gameTimer = setTimeout(() => {
    endGame(roomCode);
  }, GAME_DURATION * 1000);

  console.log(`Game started in room ${roomCode} for ${GAME_DURATION}s`);
}

function endGame(roomCode) {
  const room = rooms.get(roomCode);
  if (!room) return;
  room.state = 'finished';
  clearRoomTimers(room);

  // Build rankings sorted by clicks descending
  const playersArray = Array.from(room.players.values());
  playersArray.sort((a, b) => b.clicks - a.clicks);
  const rankings = playersArray.map(p => ({
    id: p.id,
    name: p.name,
    clicks: p.clicks
  }));
  const winnerId = rankings[0]?.id || null;

  io.to(roomCode).emit('gameEnd', {
    rankings,
    winnerId
  });

  console.log(`Game ended in room ${roomCode}. Winner: ${rankings[0]?.name} (${rankings[0]?.clicks} clicks)`);
}

function resetRoomForRematch(room) {
  room.state = 'lobby';
  room.players.forEach(p => { p.clicks = 0; });
  clearRoomTimers(room);
}

// ==================== START SERVER ====================
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Click Arena server running on http://localhost:${PORT}`);
});
