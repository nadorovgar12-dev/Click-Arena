/*****************************************************
 * CLICK ARENA - Client-side Game Logic
 * Handles UI, Socket.IO communication, canvas rendering,
 * click detection, CPS calculation, and all game states.
 *****************************************************/

// ==================== DOM ELEMENTS ====================
// Screens
const menuScreen = document.getElementById('menuScreen');
const lobbyScreen = document.getElementById('lobbyScreen');
const gameScreen = document.getElementById('gameScreen');
const endScreen = document.getElementById('endScreen');
const screens = [menuScreen, lobbyScreen, gameScreen, endScreen];

// Menu elements
const usernameInput = document.getElementById('usernameInput');
const createRoomBtn = document.getElementById('createRoomBtn');
const roomCodeInput = document.getElementById('roomCodeInput');
const joinRoomBtn = document.getElementById('joinRoomBtn');

// Lobby elements
const lobbyRoomCode = document.getElementById('lobbyRoomCode');
const playerList = document.getElementById('playerList');
const startGameBtn = document.getElementById('startGameBtn');
const lobbyWaitingMsg = document.getElementById('lobbyWaitingMsg');
const leaveLobbyBtn = document.getElementById('leaveLobbyBtn');

// Game HUD
const gameTimer = document.getElementById('gameTimer');
const gameYourScore = document.getElementById('gameYourScore');
const gameCPS = document.getElementById('gameCPS');
const gameLeaderboard = document.getElementById('gameLeaderboard');
const clickTarget = document.getElementById('clickTarget');
const rippleContainer = document.getElementById('rippleContainer');
const countdownOverlay = document.getElementById('countdownOverlay');
const countdownNumber = document.getElementById('countdownNumber');

// End screen
const winnerName = document.getElementById('winnerName');
const winnerClicks = document.getElementById('winnerClicks');
const finalRankings = document.getElementById('finalRankings');
const rematchBtn = document.getElementById('rematchBtn');
const backToLobbyBtn = document.getElementById('backToLobbyBtn');
const backToMenuBtn = document.getElementById('backToMenuBtn');

// Toast container
const toastContainer = document.getElementById('toastContainer');

// Canvas elements
const gameCanvas = document.getElementById('gameCanvas');
const ctx = gameCanvas.getContext('2d');
const bgCanvas = document.getElementById('bgCanvas');
const bgCtx = bgCanvas.getContext('2d');

// ==================== GAME STATE ====================
let socket;
let playerName = '';
let roomCode = '';
let isHost = false;
let players = [];               // Current players in room/game
let gameActive = false;
let gameDuration = 10;          // seconds (set by server)
let gameStartTime = 0;
let gameEndTime = 0;
let localClicks = 0;           // Player's own clicks this round
let localCPS = 0;
let lastClicksForCPS = 0;
let cpsInterval = null;
let countdownActive = false;
let animationFrameId = null;

// Player visual data for canvas
let playerVisuals = new Map(); // playerId -> { name, color, angle, clickPulse }

// Predefined colors for players
const playerColors = [
    '#FF3366', '#00E5FF', '#FFD700', '#00FF88',
    '#FF6B6B', '#7B68EE', '#FF8C00', '#00CED1',
    '#FF1493', '#ADFF2F'
];

// ==================== UTILITY FUNCTIONS ====================
function showScreen(screenId) {
    screens.forEach(screen => screen.classList.remove('active'));
    const target = document.getElementById(screenId);
    if (target) target.classList.add('active');
}

function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    toast.className = `toast toast-${type}`;
    toast.textContent = message;
    toastContainer.appendChild(toast);
    setTimeout(() => {
        toast.classList.add('fade-out');
        setTimeout(() => toast.remove(), 300);
    }, 2500);
}

function sanitizeInput(str) {
    return str.trim().replace(/[<>]/g, '');
}

function generateRandomColor() {
    return playerColors[Math.floor(Math.random() * playerColors.length)];
}

// ==================== SOCKET CONNECTION ====================
function connectSocket() {
    // Connect to the same host that served the page
    socket = io({
        transports: ['websocket', 'polling'],
        upgrade: true
    });

    // --- Connection Events ---
    socket.on('connect', () => {
        console.log('Connected to server:', socket.id);
    });

    socket.on('disconnect', () => {
        console.log('Disconnected from server');
        if (gameActive) {
            // If disconnected during game, return to menu
            resetGameState();
            showScreen('menuScreen');
            showToast('Connection lost', 'error');
        }
    });

    // --- Room Events ---
    socket.on('roomCreated', ({ roomCode: code }) => {
        roomCode = code;
        isHost = true;
        lobbyRoomCode.textContent = code;
        showScreen('lobbyScreen');
        showToast(`Room created! Code: ${code}`, 'success');
    });

    socket.on('roomJoined', ({ roomCode: code, players: roomPlayers }) => {
        roomCode = code;
        isHost = false;
        lobbyRoomCode.textContent = code;
        updatePlayerList(roomPlayers);
        showScreen('lobbyScreen');
        showToast(`Joined room ${code}`, 'success');
    });

    socket.on('roomUpdate', ({ players: roomPlayers }) => {
        updatePlayerList(roomPlayers);
        // Check if current player is host (first in list)
        const me = roomPlayers.find(p => p.id === socket.id);
        if (me) {
            isHost = me.isHost;
        }
    });

    socket.on('roomError', ({ message }) => {
        showToast(message, 'error');
    });

    // --- Game Flow Events ---
    socket.on('gameCountdown', ({ count }) => {
        showCountdown(count);
    });

    socket.on('gameStart', ({ duration, players: gamePlayers }) => {
        startGameClient(duration, gamePlayers);
    });

    socket.on('scoreUpdate', ({ playerId, clicks }) => {
        // Update local record for given player
        const player = players.find(p => p.id === playerId);
        if (player) {
            player.clicks = clicks;
        }
        // Trigger visual pulse for that player
        if (playerVisuals.has(playerId)) {
            const vis = playerVisuals.get(playerId);
            vis.clickPulse = 1.0; // max pulse
        }
        updateGameLeaderboard();
        if (playerId === socket.id) {
            localClicks = clicks;
            gameYourScore.textContent = localClicks;
        }
    });

    socket.on('gameTimerSync', ({ timeLeft }) => {
        // Optional: synchronize timer with server if needed
    });

    socket.on('gameEnd', ({ rankings, winnerId }) => {
        endGame(rankings, winnerId);
    });

    socket.on('rematchReset', () => {
        resetGameState();
        showScreen('lobbyScreen');
    });

    // --- Player Disconnect Handling ---
    socket.on('playerDisconnected', ({ playerId, playerName }) => {
        showToast(`${playerName} disconnected`, 'warning');
        if (gameActive) {
            // Remove from local players
            players = players.filter(p => p.id !== playerId);
            playerVisuals.delete(playerId);
            updateGameLeaderboard();
        }
    });
}

// ==================== MENU HANDLERS ====================
function handleCreateRoom() {
    const name = sanitizeInput(usernameInput.value);
    if (!name) {
        showToast('Please enter a username', 'warning');
        return;
    }
    playerName = name;
    if (socket && socket.connected) {
        socket.emit('createRoom', { playerName });
    } else {
        showToast('Not connected to server', 'error');
    }
}

function handleJoinRoom() {
    const name = sanitizeInput(usernameInput.value);
    const code = sanitizeInput(roomCodeInput.value).toUpperCase();
    if (!name) {
        showToast('Please enter a username', 'warning');
        return;
    }
    if (!code) {
        showToast('Please enter a room code', 'warning');
        return;
    }
    playerName = name;
    if (socket && socket.connected) {
        socket.emit('joinRoom', { playerName, roomCode: code });
    } else {
        showToast('Not connected to server', 'error');
    }
}

createRoomBtn.addEventListener('click', handleCreateRoom);
joinRoomBtn.addEventListener('click', handleJoinRoom);

// Allow Enter key to join/create
usernameInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
        if (roomCodeInput.value) {
            handleJoinRoom();
        } else {
            handleCreateRoom();
        }
    }
});
roomCodeInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') handleJoinRoom();
});

// ==================== LOBBY FUNCTIONS ====================
function updatePlayerList(roomPlayers) {
    players = roomPlayers;
    // Re-render player list UI
    playerList.innerHTML = '';
    roomPlayers.forEach((player, index) => {
        const li = document.createElement('li');
        li.className = 'player-item';
        li.innerHTML = `
            <span class="player-color" style="background-color: ${getPlayerColor(player.id)}"></span>
            <span class="player-name">${escapeHtml(player.name)}</span>
            ${player.isHost ? '<span class="host-badge">HOST</span>' : ''}
            ${player.id === socket.id ? '<span class="you-badge">YOU</span>' : ''}
        `;
        playerList.appendChild(li);
    });

    // Show/hide start button based on host status
    if (isHost) {
        startGameBtn.style.display = 'inline-block';
        lobbyWaitingMsg.style.display = 'none';
    } else {
        startGameBtn.style.display = 'none';
        lobbyWaitingMsg.style.display = 'block';
    }
}

function getPlayerColor(playerId) {
    // Use a deterministic color from ID (simple hash)
    let hash = 0;
    for (let i = 0; i < playerId.length; i++) {
        hash = playerId.charCodeAt(i) + ((hash << 5) - hash);
    }
    const index = Math.abs(hash) % playerColors.length;
    return playerColors[index];
}

function escapeHtml(text) {
    const map = {
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#039;'
    };
    return text.replace(/[&<>"']/g, (m) => map[m]);
}

startGameBtn.addEventListener('click', () => {
    if (isHost && socket) {
        socket.emit('startGame');
    }
});

leaveLobbyBtn.addEventListener('click', () => {
    if (socket) {
        socket.emit('leaveRoom');
    }
    resetGameState();
    showScreen('menuScreen');
});

// ==================== GAME FUNCTIONS ====================
function showCountdown(count) {
    countdownActive = true;
    countdownOverlay.style.display = 'flex';
    countdownNumber.textContent = count;
    // Animate countdown
    countdownNumber.classList.add('pop');
    setTimeout(() => countdownNumber.classList.remove('pop'), 100);
    if (count === 0) {
        countdownNumber.textContent = 'GO!';
        setTimeout(() => {
            countdownOverlay.style.display = 'none';
            countdownActive = false;
        }, 500);
    }
}

function startGameClient(duration, gamePlayers) {
    gameDuration = duration;
    gameActive = true;
    localClicks = 0;
    gameYourScore.textContent = '0';
    gameCPS.textContent = '0.0';
    players = gamePlayers.map(p => ({ ...p, clicks: 0 }));
    
    // Prepare player visuals for canvas
    playerVisuals.clear();
    players.forEach((player, index) => {
        const angle = (index / players.length) * Math.PI * 2;
        playerVisuals.set(player.id, {
            name: player.name,
            color: getPlayerColor(player.id),
            angle: angle,
            clickPulse: 0
        });
    });

    // Initialize leaderboard
    updateGameLeaderboard();

    // Setup timer
    gameStartTime = Date.now();
    gameEndTime = gameStartTime + (duration * 1000);
    startLocalTimer();

    // Start CPS counter
    lastClicksForCPS = 0;
    if (cpsInterval) clearInterval(cpsInterval);
    cpsInterval = setInterval(updateCPS, 200);

    // Show game screen
    showScreen('gameScreen');

    // Start canvas rendering loop
    if (animationFrameId) cancelAnimationFrame(animationFrameId);
    animateGameCanvas();
}

function startLocalTimer() {
    const updateTimer = () => {
        if (!gameActive) return;
        const now = Date.now();
        const remaining = Math.max(0, (gameEndTime - now) / 1000);
        gameTimer.textContent = remaining.toFixed(1);
        if (remaining <= 0) {
            gameTimer.textContent = '0.0';
            return;
        }
        requestAnimationFrame(updateTimer);
    };
    updateTimer();
}

function updateCPS() {
    // CPS based on clicks in last second
    // We'll use a sliding window approach: store click timestamps in an array
    // But simpler: difference in clicks since last check (0.2s) then *5
    const currentClicks = localClicks;
    const diff = currentClicks - lastClicksForCPS;
    localCPS = diff * 5; // because interval is 200ms (0.2s)
    lastClicksForCPS = currentClicks;
    gameCPS.textContent = localCPS.toFixed(1);
}

// Canvas rendering for the game arena
function animateGameCanvas() {
    if (!gameActive) {
        // If game not active, just clear
        ctx.clearRect(0, 0, gameCanvas.width, gameCanvas.height);
        animationFrameId = requestAnimationFrame(animateGameCanvas);
        return;
    }

    const w = gameCanvas.width;
    const h = gameCanvas.height;
    ctx.clearRect(0, 0, w, h);

    // Draw arena background (radial gradient)
    const gradient = ctx.createRadialGradient(w/2, h/2, 0, w/2, h/2, w * 0.7);
    gradient.addColorStop(0, '#1a1a2e');
    gradient.addColorStop(0.7, '#16213e');
    gradient.addColorStop(1, '#0f0f1a');
    ctx.fillStyle = gradient;
    ctx.fillRect(0, 0, w, h);

    // Draw central target zone (glowing ring)
    const centerX = w / 2;
    const centerY = h / 2;
    const targetRadius = w * 0.25;

    // Pulsing glow based on game active
    const pulse = 1 + 0.05 * Math.sin(Date.now() * 0.01);
    ctx.save();
    ctx.shadowColor = '#00e5ff';
    ctx.shadowBlur = 30 * pulse;
    ctx.strokeStyle = '#00e5ff';
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.arc(centerX, centerY, targetRadius, 0, Math.PI * 2);
    ctx.stroke();
    
    // Inner glow ring
    ctx.shadowBlur = 15;
    ctx.lineWidth = 2;
    ctx.strokeStyle = '#ffd700';
    ctx.beginPath();
    ctx.arc(centerX, centerY, targetRadius * 0.7, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    // Draw player markers around the target
    const playerPositions = [];
    playerVisuals.forEach((vis, playerId) => {
        const angle = vis.angle;
        const distance = targetRadius * 1.5;
        const px = centerX + Math.cos(angle) * distance;
        const py = centerY + Math.sin(angle) * distance;

        // Pulse effect on click
        let radius = 25;
        if (vis.clickPulse > 0.01) {
            radius += vis.clickPulse * 20;
            vis.clickPulse *= 0.9; // decay
        } else {
            vis.clickPulse = 0;
        }

        // Draw player circle
        ctx.save();
        ctx.shadowColor = vis.color;
        ctx.shadowBlur = 15;
        ctx.beginPath();
        ctx.arc(px, py, radius, 0, 2 * Math.PI);
        ctx.fillStyle = vis.color;
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 2;
        ctx.stroke();
        ctx.restore();

        // Draw player name
        ctx.font = 'bold 12px "Rajdhani", sans-serif';
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'center';
        ctx.fillText(vis.name, px, py - radius - 10);

        // Store position for click detection (if needed)
        playerPositions.push({ id: playerId, x: px, y: py, radius });
    });

    // Update pulsating values for canvas update
    animationFrameId = requestAnimationFrame(animateGameCanvas);
}

// Click handling (on the big target button)
clickTarget.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (!gameActive || countdownActive) return;
    registerClick(e);
});

clickTarget.addEventListener('touchstart', (e) => {
    e.preventDefault(); // Prevent zooming and scrolling
    if (!gameActive || countdownActive) return;
    // Handle multi-touch: for each touch point, register a click
    for (let i = 0; i < e.touches.length; i++) {
        registerClick(e.touches[i]);
    }
}, { passive: false });

function registerClick(event) {
    // Local visual feedback (ripple)
    createRipple(event);
    
    // Send click to server
    if (socket && gameActive) {
        socket.emit('playerClick');
        // Optimistic local increment (will be overwritten by server score)
        localClicks++;
        gameYourScore.textContent = localClicks;
        // CPS will update next interval
    }
}

// Ripple effect on target
function createRipple(event) {
    const target = clickTarget.getBoundingClientRect();
    let clientX, clientY;
    if (event.touches) {
        // Touch event
        clientX = event.clientX;
        clientY = event.clientY;
    } else {
        clientX = event.clientX;
        clientY = event.clientY;
    }
    
    const ripple = document.createElement('div');
    ripple.className = 'ripple';
    ripple.style.left = (clientX - target.left) + 'px';
    ripple.style.top = (clientY - target.top) + 'px';
    rippleContainer.appendChild(ripple);
    
    // Animate and remove
    requestAnimationFrame(() => {
        ripple.style.transform = 'scale(2)';
        ripple.style.opacity = '0';
    });
    setTimeout(() => {
        ripple.remove();
    }, 600);
}

// Live leaderboard update
function updateGameLeaderboard() {
    if (!players.length) return;
    // Sort by clicks descending
    const sorted = [...players].sort((a, b) => (b.clicks || 0) - (a.clicks || 0));
    gameLeaderboard.innerHTML = '';
    sorted.forEach((player, index) => {
        const item = document.createElement('div');
        item.className = 'leaderboard-item';
        item.innerHTML = `
            <span class="lb-rank">${index + 1}</span>
            <span class="lb-name">${escapeHtml(player.name)}</span>
            <span class="lb-clicks">${player.clicks || 0}</span>
        `;
        // Highlight current player
        if (player.id === socket.id) {
            item.style.background = 'rgba(0, 229, 255, 0.2)';
        }
        gameLeaderboard.appendChild(item);
    });
}

// ==================== END GAME ====================
function endGame(rankings, winnerId) {
    gameActive = false;
    if (animationFrameId) cancelAnimationFrame(animationFrameId);
    if (cpsInterval) clearInterval(cpsInterval);

    // Show end screen
    showScreen('endScreen');

    // Find winner
    const winner = rankings.find(p => p.id === winnerId);
    if (winner) {
        winnerName.textContent = winner.name;
        winnerClicks.textContent = `${winner.clicks} clicks`;
    }

    // Display rankings
    finalRankings.innerHTML = '';
    rankings.forEach((player, index) => {
        const li = document.createElement('li');
        li.className = 'ranking-item';
        li.innerHTML = `
            <span class="rank-number">#${index + 1}</span>
            <span class="rank-name">${escapeHtml(player.name)}</span>
            <span class="rank-clicks">${player.clicks} clicks</span>
        `;
        if (player.id === socket.id) {
            li.classList.add('you-ranking');
        }
        finalRankings.appendChild(li);
    });

    // Show rematch button only for host
    if (isHost) {
        rematchBtn.style.display = 'inline-block';
    } else {
        rematchBtn.style.display = 'none';
    }
}

function resetGameState() {
    gameActive = false;
    countdownActive = false;
    localClicks = 0;
    localCPS = 0;
    if (cpsInterval) clearInterval(cpsInterval);
    if (animationFrameId) cancelAnimationFrame(animationFrameId);
    countdownOverlay.style.display = 'none';
}

// Rematch button
rematchBtn.addEventListener('click', () => {
    if (isHost && socket) {
        socket.emit('rematch');
    }
});

// Back to lobby from end screen
backToLobbyBtn.addEventListener('click', () => {
    if (socket) {
        // The player stays in room, so we just go back to lobby screen
        // Server should have kept room data; re-send room update.
        socket.emit('requestRoomUpdate');
    }
    resetGameState();
    showScreen('lobbyScreen');
});

// Back to main menu from end screen
backToMenuBtn.addEventListener('click', () => {
    if (socket) {
        socket.emit('leaveRoom');
    }
    resetGameState();
    showScreen('menuScreen');
});

// ==================== BACKGROUND CANVAS PARTICLES ====================
const particles = [];
const bgParticleCount = 60;

function initBgParticles() {
    for (let i = 0; i < bgParticleCount; i++) {
        particles.push({
            x: Math.random() * window.innerWidth,
            y: Math.random() * window.innerHeight,
            radius: Math.random() * 2 + 1,
            speedX: (Math.random() - 0.5) * 0.5,
            speedY: (Math.random() - 0.5) * 0.5,
            opacity: Math.random() * 0.5 + 0.3,
            color: `rgba(0, 229, 255, ${Math.random() * 0.4})`
        });
    }
}

function animateBgParticles() {
    bgCtx.clearRect(0, 0, bgCanvas.width, bgCanvas.height);
    particles.forEach(p => {
        p.x += p.speedX;
        p.y += p.speedY;
        if (p.x < 0) p.x = bgCanvas.width;
        if (p.x > bgCanvas.width) p.x = 0;
        if (p.y < 0) p.y = bgCanvas.height;
        if (p.y > bgCanvas.height) p.y = 0;

        bgCtx.beginPath();
        bgCtx.arc(p.x, p.y, p.radius, 0, Math.PI * 2);
        bgCtx.fillStyle = p.color;
        bgCtx.fill();
    });
    requestAnimationFrame(animateBgParticles);
}

function resizeCanvases() {
    bgCanvas.width = window.innerWidth;
    bgCanvas.height = window.innerHeight;
    gameCanvas.width = gameCanvas.offsetWidth || 400;
    gameCanvas.height = gameCanvas.offsetHeight || 400;
}
window.addEventListener('resize', resizeCanvases);

// ==================== INITIALIZATION ====================
function init() {
    resizeCanvases();
    initBgParticles();
    animateBgParticles();
    connectSocket();
    // Set default screen
    showScreen('menuScreen');
    // Pre-fill random username for fun
    usernameInput.value = 'Player' + Math.floor(Math.random() * 1000);
}

// Start everything when DOM is ready
window.addEventListener('DOMContentLoaded', init);
