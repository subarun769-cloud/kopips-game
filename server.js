const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

const DATA_FILE = path.join(__dirname, 'users.json');
const ADMIN_PASSWORD = "admin002"; 

let withdrawQueue = [];
let activeMinesGames = {};
let activeTowerGames = {};
let chatHistory = []; // Menyimpan 30 chat terakhir
let adminLogs = [];   // Log aktivitas untuk panel admin

function loadUsers() {
    if (!fs.existsSync(DATA_FILE)) {
        fs.writeFileSync(DATA_FILE, JSON.stringify({}));
    }
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function saveUsers(users) {
    fs.writeFileSync(DATA_FILE, JSON.stringify(users, null, 2));
}

// Fungsi pembantu untuk membuat log admin
function addAdminLog(action) {
    const time = new Date().toLocaleTimeString('id-ID');
    adminLogs.unshift(`[${time}] ${action}`);
    if (adminLogs.length > 50) adminLogs.pop();
}

// Fungsi kirim update data terbaru ke admin
function broadcastToAdmin() {
    let users = loadUsers();
    let userList = Object.keys(users).map(username => ({
        username,
        balance: users[username].balance,
        isBanned: users[username].isBanned || false
    }));
    io.to('admin_room').emit('adminFullUpdate', {
        users: userList,
        withdrawQueue: withdrawQueue,
        adminLogs: adminLogs
    });
}

// Fungsi update leaderboard ke semua player
function broadcastLeaderboard() {
    let users = loadUsers();
    let sorted = Object.keys(users)
        .map(username => ({ username, balance: users[username].balance }))
        .sort((a, b) => b.balance - a.balance)
        .slice(0, 5); // Ambil top 5
    io.emit('updateLeaderboard', sorted);
}

io.on('connection', (socket) => {
    let currentUser = null;

    // Kirim chat history & leaderboard ke user baru yang connect
    socket.emit('chatHistory', chatHistory);
    broadcastLeaderboard();

    // REGISTRASI & LOGIN
    socket.on('register', (data) => {
        const { username, password } = data;
        if (!username || !password) return socket.emit('authError', 'Form tidak boleh kosong!');
        if (username.toLowerCase() === 'admin') return socket.emit('authError', 'Nama ilegal!');
        
        let users = loadUsers();
        if (users[username]) return socket.emit('authError', 'Username terdaftar!');

        users[username] = { password: password, balance: 500, isBanned: false };
        saveUsers(users);
        
        socket.emit('authSuccess', { msg: 'Registrasi Berhasil! Silakan Login.' });
        addAdminLog(`User baru mendaftar: ${username}`);
        broadcastToAdmin();
        broadcastLeaderboard();
    });

    socket.on('login', (data) => {
        const { username, password } = data;
        let users = loadUsers();
        
        if (!users[username] || users[username].password !== password) {
            return socket.emit('authError', 'Akun tidak ditemukan / salah!');
        }
        if (users[username].isBanned) {
            return socket.emit('authError', '❌ Akun Anda telah DI-BANNED oleh admin!');
        }

        currentUser = username;
        socket.emit('loginSuccess', { username, balance: users[username].balance });
    });

    // FITUR LIVE CHAT BOX
    socket.on('sendMessage', (msg) => {
        if (!currentUser) return;
        let users = loadUsers();
        if (users[currentUser].isBanned) return;

        const chatData = { username: currentUser, message: msg };
        chatHistory.push(chatData);
        if (chatHistory.length > 30) chatHistory.shift();

        io.emit('newMessage', chatData);
    });

    // WITHDRAW SYSTEM PLAYER
    socket.on('playerWithdrawRequest', (data) => {
        const { username, amount, worldName } = data;
        let users = loadUsers();

        if(!users[username] || users[username].isBanned) return;
        if(users[username].balance < amount) {
            return socket.emit('withdrawResponse', { msg: '❌ Gagal! Saldo tidak mencukupi.' });
        }

        users[username].balance -= amount;
        saveUsers(users);

        withdrawQueue.push({ username, amount, worldName });

        socket.emit('updateBalance', users[username].balance);
        socket.emit('withdrawResponse', { msg: `✅ Sukses! Permintaan tarik ${amount} DL di world [${worldName}] dikirim ke admin.` });
        addAdminLog(`${username} meminta WD sebesar ${amount} DL`);
        broadcastToAdmin();
        broadcastLeaderboard();
    });

    // ADMIN SYSTEM
    socket.on('adminLogin', (password) => {
        if (password === ADMIN_PASSWORD) {
            socket.join('admin_room');
            socket.emit('adminLoginSuccess');
            broadcastToAdmin();
        } else {
            socket.emit('adminLoginFailed', 'Password Salah!');
        }
    });

    socket.on('adminAdjustBalance', (data) => {
        const { targetUser, type, amount } = data;
        let users = loadUsers();
        if (!users[targetUser]) return;
        
        if (type === 'deposit') users[targetUser].balance += amount;
        else if (type === 'withdraw') users[targetUser].balance = Math.max(0, users[targetUser].balance - amount);

        saveUsers(users);
        addAdminLog(`Admin mengubah saldo ${targetUser} (${type}: ${amount} DL)`);
        broadcastToAdmin(); 
        broadcastLeaderboard();
        io.emit('forceUpdateBalance', { username: targetUser, newBalance: users[targetUser].balance });
    });

    socket.on('adminToggleBanned', (targetUser) => {
        let users = loadUsers();
        if (!users[targetUser]) return;

        users[targetUser].isBanned = !users[targetUser].isBanned;
        saveUsers(users);
        
        addAdminLog(`Admin mengubah status ban ${targetUser} menjadi: ${users[targetUser].isBanned}`);
        
        if (users[targetUser].isBanned) {
            io.emit('forceKickBanned', targetUser);
        }
        
        broadcastToAdmin();
    });

    socket.on('adminClearWithdrawRow', (index) => {
        if(withdrawQueue[index]) {
            const row = withdrawQueue[index];
            addAdminLog(`Admin menyelesaikan/menghapus WD ${row.username} (${row.amount} DL)`);
            withdrawQueue.splice(index, 1);
            broadcastToAdmin();
        }
    });

    // GAME LOGIC UTILITY
    function updateUserBalance(username, amount, isWin = true) {
        let users = loadUsers();
        if (!users[username]) return;
        if (isWin) users[username].balance += amount;
        else users[username].balance -= amount;
        saveUsers(users);
        socket.emit('updateBalance', users[username].balance);
        broadcastToAdmin();
        broadcastLeaderboard();
    }

    function sendLiveFeed(gameName, bet, status, profit = 0) {
        if (!currentUser) return;
        io.emit('newLiveFeed', {
            username: currentUser,
            gameName,
            bet,
            status,
            profit
        });
    }

    function getPlayerBalance() {
        if (!currentUser) return 0;
        let users = loadUsers();
        return users[currentUser] ? users[currentUser].balance : 0;
    }

    // MINES GAME
    socket.on('startMines', (data) => {
        if (!currentUser) return socket.emit('errorMsg', 'Login dulu!');
        const { bet, bombCount } = data;
        let currentBal = getPlayerBalance();
        if (currentBal < bet || bet <= 0) return socket.emit('errorMsg', 'Saldo habis!');
        updateUserBalance(currentUser, bet, false);
        
        let board = Array(25).fill('diamond');
        let bombsPlaced = 0;
        while (bombsPlaced < bombCount) {
            let randIdx = Math.floor(Math.random() * 25);
            if (board[randIdx] !== 'mine') { board[randIdx] = 'mine'; bombsPlaced++; }
        }
        activeMinesGames[socket.id] = { bet, bombCount, board, openedCount: 0, currentMultiplier: 1.0 };
        socket.emit('minesStarted');
    });

    socket.on('revealMinesIndex', (index) => {
        if (!currentUser || !activeMinesGames[socket.id]) return;
        let game = activeMinesGames[socket.id];
        if (game.board[index] === 'mine') {
            sendLiveFeed('Mines 💣', game.bet, 'Lose', 0);
            socket.emit('minesGameOver', { won: false, board: game.board, index });
            delete activeMinesGames[socket.id];
        } else {
            game.openedCount++;
            game.currentMultiplier += (0.04 * game.bombCount);
            socket.emit('minesSuccess', { index, multiplier: game.currentMultiplier.toFixed(2), profit: (game.bet * game.currentMultiplier).toFixed(1) });
        }
    });

    socket.on('minesCashout', () => {
        if (!currentUser || !activeMinesGames[socket.id]) return;
        let game = activeMinesGames[socket.id];
        let winAmount = Math.floor(game.bet * game.currentMultiplier);
        updateUserBalance(currentUser, winAmount, true);
        
        sendLiveFeed('Mines 💎', game.bet, 'Win', winAmount - game.bet);
        let savedBoard = game.board;
        delete activeMinesGames[socket.id];
        socket.emit('minesGameOver', { won: true, board: savedBoard, winAmount });
    });

    // TOWER GAME
    socket.on('startTower', (data) => {
        if (!currentUser) return socket.emit('errorMsg', 'Login!');
        const { bet, difficulty } = data; 
        let currentBal = getPlayerBalance();
        if (currentBal < bet || bet <= 0) return socket.emit('errorMsg', 'Saldo kurang!');
        updateUserBalance(currentUser, bet, false);
        let totalTilesPerRow = (difficulty === 'ez') ? 4 : 3; 
        let multiplierGrowth = (difficulty === 'ez') ? 1.25 : 1.45; 
        let towerConfig = [];
        for (let i = 0; i < 5; i++) {
            let row = Array(totalTilesPerRow).fill('safe');
            row[Math.floor(Math.random() * totalTilesPerRow)] = 'bomb'; 
            towerConfig.push(row);
        }
        activeTowerGames[socket.id] = { bet, config: towerConfig, currentFloor: 0, currentMultiplier: 1.0, growth: multiplierGrowth, tilesCount: totalTilesPerRow };
        socket.emit('towerStarted', { tilesCount: totalTilesPerRow });
    });

    socket.on('chooseTowerTile', (data) => {
        if (!currentUser || !activeTowerGames[socket.id]) return;
        const { tileIdx } = data;
        let game = activeTowerGames[socket.id];
        if (game.config[game.currentFloor][tileIdx] === 'bomb') {
            sendLiveFeed('Tower 💥', game.bet, 'Lose', 0);
            let savedConfig = game.config;
            delete activeTowerGames[socket.id];
            socket.emit('towerGameOver', { won: false, config: savedConfig, failedTile: tileIdx });
        } else {
            game.currentFloor++;
            game.currentMultiplier *= game.growth; 
            if (game.currentFloor === 5) {
                let winAmount = Math.floor(game.bet * game.currentMultiplier);
                updateUserBalance(currentUser, winAmount, true);
                sendLiveFeed('Tower 👑', game.bet, 'Win', winAmount - game.bet);
                let savedConfig = game.config;
                delete activeTowerGames[socket.id];
                socket.emit('towerGameOver', { won: true, config: savedConfig, winAmount, successTile: tileIdx });
            } else {
                socket.emit('towerNextFloor', { nextFloor: game.currentFloor, multiplier: game.currentMultiplier.toFixed(2), successTile: tileIdx });
            }
        }
    });

    socket.on('towerCashout', () => {
        if (!currentUser || !activeTowerGames[socket.id]) return;
        let game = activeTowerGames[socket.id];
        let winAmount = Math.floor(game.bet * game.currentMultiplier);
        updateUserBalance(currentUser, winAmount, true);
        sendLiveFeed('Tower 🗼', game.bet, 'Win', winAmount - game.bet);
        let savedConfig = game.config;
        delete activeTowerGames[socket.id];
        socket.emit('towerGameOver', { won: true, config: savedConfig, winAmount });
    });

    // COIN FLIP GAME
    socket.on('playCoinFlip', (data) => {
        if (!currentUser) return socket.emit('errorMsg', 'Login dulu!');
        const { bet, choice } = data;
        let currentBal = getPlayerBalance();
        if (currentBal < bet || bet <= 0) return socket.emit('errorMsg', 'Saldo tipis!');
        updateUserBalance(currentUser, bet, false);
        let coinResult = Math.random() < 0.5 ? 'angka' : 'gambar';
        let won = (choice === coinResult);
        let winAmount = won ? Math.floor(bet * 2) : 0;
        if (won) {
            updateUserBalance(currentUser, winAmount, true);
            sendLiveFeed('CoinFlip 🪙', bet, 'Win', winAmount - bet);
        } else {
            sendLiveFeed('CoinFlip 🪙', bet, 'Lose', 0);
        }
        socket.emit('coinFlipResult', { won, result: coinResult, winAmount });
    });

    socket.on('disconnect', () => {
        delete activeMinesGames[socket.id];
        delete activeTowerGames[socket.id];
    });
});

server.listen(3000, () => console.log('Server running on http://localhost:3000'));