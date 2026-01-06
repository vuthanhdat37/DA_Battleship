const { GameLogic, SHIPS } = require('../utils/gameLogic');
const Database = require('../config/database');

// Lưu trữ rooms và games đang chơi trong memory
const rooms = new Map(); //Lưu phòng chờ / lobby
const games = new Map();  //Lưu game đang chơi
const playerSockets = new Map(); // userId -> socketId
const matchmakingQueue = []; // Queue for Quick Play: [{socketId, userId, username, isGuest, guestDisplayName, queuedAt}]

//“Server lưu trạng thái lobby và game trong bộ nhớ để xử lý realtime.”

class GameHandler {
    constructor(io) {
        this.io = io;
    }

    // Generate 6-character room code (uppercase + digits)
    generateRoomCode() {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
        let code = '';
        for (let i = 0; i < 6; i++) {
            code += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        // Check if code already exists
        for (const room of rooms.values()) {
            if (room.code === code) {
                return this.generateRoomCode(); // Recursive retry
            }
        }
        return code;
    }

    // Helper: Find room by code (6-char) OR by roomId (room_xxx)
    // Returns { room, roomId } or null
    findRoomByCodeOrId(identifier) {
        if (!identifier) return null;
        
        // First try direct lookup by roomId
        if (rooms.has(identifier)) {
            return { room: rooms.get(identifier), roomId: identifier };
        }
        
        // Then search by code
        for (const [rid, r] of rooms.entries()) {
            if (r.code === identifier) {
                return { room: r, roomId: rid };
            }
        }
        
        return null;
    }

    // Helper: Find game by code (6-char) OR by roomId (room_xxx)
    // Returns { game, roomId } or null
    findGameByCodeOrId(identifier) {
        if (!identifier) return null;
        
        // First try direct lookup by roomId in games
        if (games.has(identifier)) {
            return { game: games.get(identifier), roomId: identifier };
        }
        
        // Then find room by code to get actual roomId
        const roomResult = this.findRoomByCodeOrId(identifier);
        if (roomResult && games.has(roomResult.roomId)) {
            return { game: games.get(roomResult.roomId), roomId: roomResult.roomId };
        }
        
        return null;
    }

    // Sanitize room object to prevent circular references
    sanitizeRoom(room) {
        if (!room) return null;
        
        return {
            id: room.id,
            code: room.code,
            isPrivate: room.isPrivate,
            status: room.status,
            player1: room.player1 ? {
                userId: room.player1.userId,
                username: room.player1.username,
                ready: room.player1.ready,
                lobbyReady: room.player1.lobbyReady,
                characterId: room.player1.characterId,
                characterLocked: room.player1.characterLocked,
                isGuest: room.player1.isGuest,
                guestDisplayName: room.player1.guestDisplayName
            } : null,
            player2: room.player2 ? {
                userId: room.player2.userId,
                username: room.player2.username,
                ready: room.player2.ready,
                lobbyReady: room.player2.lobbyReady,
                characterId: room.player2.characterId,
                characterLocked: room.player2.characterLocked,
                isGuest: room.player2.isGuest,
                guestDisplayName: room.player2.guestDisplayName
            } : null,
            characterSelectionStartTime: room.characterSelectionStartTime,
            lobbyDeadlineAt: room.lobbyDeadlineAt,
            createdAt: room.createdAt,
            gameId: room.gameId
        };
    }

    // ============ Hàm đếm ngược ở phòng chờ ============
    
    // Bắt đầu đếm ngược 60 giây cho sảnh chờ
    startLobbyCountdown(roomId, room) {
        // Xóa bộ hẹn giờ hiện có nếu có.
        this.clearLobbyCountdown(room);
        
        const LOBBY_TIMEOUT = 60000; // 60 giây
        room.lobbyDeadlineAt = Date.now() + LOBBY_TIMEOUT;
        
        room.lobbyTimer = setTimeout(() => {
            console.log(`[Lobby] 60s timeout expired for room ${room.code || roomId}`);
            this.disbandRoom(roomId, 'Ready timeout (60s expired)');
        }, LOBBY_TIMEOUT);
        
        console.log(`[Lobby] Started 60s countdown for room ${room.code || roomId}`);
    }
    
    // Xóa đồng hồ đếm ngược sảnh
    clearLobbyCountdown(room) {
        if (room.lobbyTimer) {
            clearTimeout(room.lobbyTimer);
            room.lobbyTimer = null;
            room.lobbyDeadlineAt = null;
        }
    }
    
    // Giải tán hoàn toàn phòng chat (đối với phòng chat công 
    // cộng hoặc khi người chủ trì rời khỏi phòng riêng)
    disbandRoom(roomId, reason) {
        const room = rooms.get(roomId);
        if (!room) return;
        
        console.log(`[Room] Disbanding room ${room.code || roomId}: ${reason}`);
        
        // Xóa bộ hẹn giờ
        this.clearLobbyCountdown(room);
        if (room.disconnectTimer) {
            clearTimeout(room.disconnectTimer);
            room.disconnectTimer = null;
        }
        
        // Phát đến tất cả người chơi trong phòng.
        this.io.to(roomId).emit('room:disbanded', {
            reason,
            code: 'ROOM_DISBANDED',
            roomId
        });
        
        // Dọn dẹp bản đồ
        if (room.player1) {
            const p1Socket = this.io.sockets.sockets.get(room.player1.socketId);
            if (p1Socket) p1Socket.leave(roomId);
            playerSockets.delete(room.player1.userId);
        }
        if (room.player2) {
            const p2Socket = this.io.sockets.sockets.get(room.player2.socketId);
            if (p2Socket) p2Socket.leave(roomId);
            playerSockets.delete(room.player2.userId);
        }
        
        // Xóa phòng và game
        rooms.delete(roomId);
        const gameId = room.gameId;
        if (gameId) {
            games.delete(gameId);
        }
        
        this.broadcastRoomList();
    }
    
    // Đặt lại phòng riêng về trạng thái chờ (khi người chơi 2 rời đi)
    resetPrivateToWaiting(roomId, room, reason) {
        console.log(`[Room] Resetting private room ${room.code} to waiting: ${reason}`);
        
        // Clear timers
        this.clearLobbyCountdown(room);
        if (room.disconnectTimer) {
            clearTimeout(room.disconnectTimer);
            room.disconnectTimer = null;
        }
        
        const leftPlayer = room.player2;
        
        // Đặt lại trạng thái phòng
        room.player2 = null;
        room.status = 'waiting';
        room.characterSelectionStartTime = null;
        if (room.player1) {
            room.player1.ready = false;
            room.player1.lobbyReady = false;
        }
        
        // Dọn dẹp socket của người chơi 2
        if (leftPlayer) {
            const p2Socket = this.io.sockets.sockets.get(leftPlayer.socketId);
            if (p2Socket) p2Socket.leave(roomId);
            playerSockets.delete(leftPlayer.userId);
        }
        
        // Thông báo cho chủ nhà về phòng đã được khử trùng.
        this.io.to(roomId).emit('room:playerLeft', {
            leftUserId: leftPlayer ? leftPlayer.userId : null,
            room: this.sanitizeRoom(room)
        });
        this.io.to(roomId).emit('room:updated', { 
            room: this.sanitizeRoom(room) 
        });
        
        this.broadcastRoomList();
    }
    
    // Phòng phát: sự kiện đã cập nhật
    emitRoomUpdated(roomId) {
        const room = rooms.get(roomId);
        if (room) {
            this.io.to(roomId).emit('room:updated', { 
                room: this.sanitizeRoom(room) 
            });
        }
    }
    //=========== RỜI PHÒNG =============
    // Rời khỏi phòng xử lý
    leaveRoom(socket, data) {
        const { userId } = data;
        
        // Tìm người dùng đang ở trong phòng
        let targetRoomId = null;
        let targetRoom = null;
        for (const [rid, room] of rooms.entries()) {
            if ((room.player1 && room.player1.userId === userId) || 
                (room.player2 && room.player2.userId === userId)) {
                targetRoomId = rid;
                targetRoom = room;
                break;
            }
        }
        
        if (!targetRoom) {
            return socket.emit('room:error', { 
                message: 'Not in any room',
                code: 'NOT_IN_ROOM'
            });
        }
        
        const isHost = targetRoom.player1 && targetRoom.player1.userId === userId;
        const isPrivate = targetRoom.isPrivate || false;
        const game = games.get(targetRoomId);
        

        // == NGƯỜI CHƠI RỜI KHỎI TRẬN ĐẤU TRONG KHI ĐANG DIỄN RA - đối thủ thắng ngay lập tức ============
        if (game && targetRoom.status === 'playing') {
            const leavingPlayer = targetRoom.player1?.userId === userId ? targetRoom.player1 : targetRoom.player2;
            const winner = targetRoom.player1?.userId === userId ? targetRoom.player2 : targetRoom.player1;
            
            console.log(`[Room] Player ${leavingPlayer?.username} LEFT during battle - ${winner?.username} wins!`);
            
            // Thông báo cho đối thủ
            if (winner) {
                this.io.to(targetRoomId).emit('player_disconnect_timeout', {
                    disconnectedPlayer: leavingPlayer?.username,
                    winner: winner.username,
                    message: `${leavingPlayer?.username} đã rời khỏi trận đấu!`
                });
                
                // Kết thúc trò chơi với người chiến thắng
                this.endGame(targetRoomId, winner.userId);
            }
            
            console.log(`[Room] User ${userId} left room ${targetRoom.code || targetRoomId} during battle`);
            return;
        }

        // Rời phòng bình thường (không trong trận đấu)
        if (isHost) {
            // Rời khỏi máy chủ -> luôn luôn giải tán
            this.disbandRoom(targetRoomId, 'Host left');
        } else if (isPrivate) {
            // Người chơi 2 rời phòng riêng -> thiết lập lại thành đang chờ
            this.resetPrivateToWaiting(targetRoomId, targetRoom, 'Player 2 left');
        } else {
            // Người chơi 2 rời khỏi phòng công cộng -> giải tán
            this.disbandRoom(targetRoomId, 'Player left');
        }
        
        console.log(`[Room] User ${userId} left room ${targetRoom.code || targetRoomId}`);
    }

    // Tạo room mới (giữ nguyên logic cũ cho tương thích)
    createRoom(socket, data) {
        const { userId, username } = data;

        // Kiểm tra xem user có đang trong phòng nào không
        let oldRoomId = null;
        for (const [rid, r] of rooms.entries()) {
            if ((r.player1 && r.player1.userId === userId) || (r.player2 && r.player2.userId === userId)) {
                oldRoomId = rid;
                break;
            }
        }

        // Nếu đang trong phòng cũ, rời phòng đó trước
        if (oldRoomId) {
            const oldRoom = rooms.get(oldRoomId);
            socket.leave(oldRoomId);
            
            // Di chuyển người chơi khỏi phòng cũ
            if (oldRoom.player1 && oldRoom.player1.userId === userId) {
                rooms.delete(oldRoomId); // Nếu là player1 (host), xóa phòng
            } else if (oldRoom.player2 && oldRoom.player2.userId === userId) {
                oldRoom.player2 = null; // Nếu là player2, chỉ xóa player2
                oldRoom.status = 'waiting';
            }
            
            console.log(`User ${username} left old room ${oldRoomId} to create new room`);
        }

        const roomId = this.generateRoomId();
        const room = {
            id: roomId,
            player1: { 
                userId, 
                username, 
                socketId: socket.id, 
                ready: false,
                characterId: null,
                characterLocked: false,
                isGuest: socket.isGuest || false,
                guestDisplayName: socket.guestName || null
            },
            player2: null,
            status: 'waiting', // đang chờ, chọn nhân vật, chuẩn bị, chơi, đã hoàn thành 
            createdAt: Date.now(),
            deploymentTimer: null, // Trận đấu sẽ bắt đầu khi cả hai cầu thủ đều có mặt.
            deploymentEndTime: null,
            deploymentTimerInterval: null
        };

        rooms.set(roomId, room);
        playerSockets.set(userId, socket.id);
        
        socket.join(roomId);
        socket.emit('room_created', { roomId, room: this.sanitizeRoom(room) });
        
        // Broadcast room list update
        this.broadcastRoomList();
        
        console.log(`Room ${roomId} created by ${username}`);
    }

    // Join room
    joinRoom(socket, data) {
        const { roomId, userId, username } = data;
        
        // Xác thực định dạng roomId
        if (!roomId || typeof roomId !== 'string' || roomId.length > 50) {
            return socket.emit('error', { message: 'Invalid room ID' });
        }
        
        const room = rooms.get(roomId);

        if (!room) {
            return socket.emit('error', { message: 'Room not found' });
        }

        if (room.player2) {
            return socket.emit('error', { message: 'Room is full' });
        }

        if (room.player1.userId === userId) {
            return socket.emit('error', { message: 'You are already in this room' });
        }

        // Kiểm tra xem user có đang trong phòng khác không
        let oldRoomId = null;
        for (const [rid, r] of rooms.entries()) {
            if (rid !== roomId && ((r.player1 && r.player1.userId === userId) || (r.player2 && r.player2.userId === userId))) {
                oldRoomId = rid;
                break;
            }
        }

        // Nếu đang trong phòng cũ, rời phòng đó trước
        if (oldRoomId) {
            const oldRoom = rooms.get(oldRoomId);
            socket.leave(oldRoomId);
            
            // Remove player from old room
            if (oldRoom.player1 && oldRoom.player1.userId === userId) {
                rooms.delete(oldRoomId); // Nếu là player1 (host), xóa phòng
            } else if (oldRoom.player2 && oldRoom.player2.userId === userId) {
                oldRoom.player2 = null; // Nếu là player2, chỉ xóa player2
                oldRoom.status = 'waiting';
            }
            
            console.log(`User ${username} left old room ${oldRoomId} to join room ${roomId}`);
        }

        room.player2 = { 
            userId, 
            username, 
            socketId: socket.id, 
            ready: false,
            characterId: null,
            characterLocked: false,
            isGuest: socket.isGuest || false,
            guestDisplayName: socket.guestName || null
        };
        room.status = 'character_selection';
        room.characterSelectionStartTime = Date.now(); // Thêm thời gian bắt đầu để đồng bộ timer
        
        playerSockets.set(userId, socket.id);
        socket.join(roomId);

        // Notify both players - go to character selection
        console.log(`Emitting player_joined to room ${roomId}, players:`, room.player1.username, room.player2.username);
        this.io.to(roomId).emit('player_joined', { 
            room: this.sanitizeRoom(room),
            characterSelectionStartTime: room.characterSelectionStartTime
        });
        this.broadcastRoomList();

        console.log(`${username} joined room ${roomId}`);
    }

    // Get available rooms
    getRoomList(socket) {
        const availableRooms = Array.from(rooms.values())
            .filter(room => room.status === 'waiting')
            .map(room => ({
                id: room.id,
                player1: room.player1.username,
                createdAt: room.createdAt
            }));

        socket.emit('room_list', { rooms: availableRooms });
    }

    // Character selected
    characterSelected(socket, data) {
        const { roomId, userId, characterId } = data;
        
        // Use helper to find room by code or roomId
        const result = this.findRoomByCodeOrId(roomId);

        if (!result) {
            return socket.emit('error', { message: 'Room not found' });
        }

        const { room, roomId: actualRoomId } = result;

        // Update character selection
        if (room.player1.userId === userId) {
            room.player1.characterId = characterId;
        } else if (room.player2 && room.player2.userId === userId) {
            room.player2.characterId = characterId;
        }

        // Broadcast to room
        this.io.to(actualRoomId).emit('character_selected', {
            userId,
            characterId,
            room: this.sanitizeRoom(room)
        });
    }

    // Character locked
    characterLocked(socket, data) {
        const { roomId, userId, characterId } = data;
        
        // Use helper to find room by code or roomId
        const result = this.findRoomByCodeOrId(roomId);

        if (!result) {
            return socket.emit('error', { message: 'Room not found' });
        }

        const { room, roomId: actualRoomId } = result;

        // Lock character
        if (room.player1.userId === userId) {
            room.player1.characterId = characterId;
            room.player1.characterLocked = true;
        } else if (room.player2 && room.player2.userId === userId) {
            room.player2.characterId = characterId;
            room.player2.characterLocked = true;
        }

        // Broadcast to room
        this.io.to(actualRoomId).emit('character_locked', {
            userId,
            characterId,
            room
        });

        // Check if both locked -> go to placement
        if (room.player1.characterLocked && room.player2 && room.player2.characterLocked) {
            room.status = 'preparing';
            this.io.to(actualRoomId).emit('character_selection_complete', { room });
        }
    }

    // Player ready (đã đặt tàu xong)
    playerReady(socket, data) {
        const { roomId, userId, ships, board } = data;
        
        console.log('[GameHandler] 🎯 playerReady called');
        console.log('[GameHandler] roomId (from client):', roomId);
        console.log('[GameHandler] userId:', userId);
        console.log('[GameHandler] ships:', ships ? ships.length : 'none');
        
        // Use helper to find room by code or roomId
        const result = this.findRoomByCodeOrId(roomId);

        if (!result) {
            console.error('[GameHandler] ❌ Room not found:', roomId);
            return socket.emit('error', { message: 'Room not found' });
        }
        
        const { room, roomId: actualRoomId } = result;
        console.log('[GameHandler] ✅ Room found. Actual roomId:', actualRoomId);
        console.log('[GameHandler] Current status:', {
            player1Ready: room.player1?.ready,
            player2Ready: room.player2?.ready
        });

        // Validate ships
        if (!GameLogic.isValidBoard(ships)) {
            console.error('[GameHandler] ❌ Invalid ship placement');
            return socket.emit('error', { message: 'Invalid ship placement' });
        }

        // Set player ready
        if (room.player1.userId === userId) {
            room.player1.ready = true;
            room.player1.ships = ships;
            room.player1.board = board;
            console.log('[GameHandler] 🔵 Player 1 marked as ready');
        } else if (room.player2 && room.player2.userId === userId) {
            room.player2.ready = true;
            room.player2.ships = ships;
            room.player2.board = board;
            console.log('[GameHandler] 🔴 Player 2 marked as ready');
        }

        // Check if both ready -> start game
        console.log(`[GameHandler] Checking ready status - Player1: ${room.player1.ready}, Player2: ${room.player2 ? room.player2.ready : false}`);
        
        console.log('[GameHandler] Updated room status:', {
            player1Ready: room.player1?.ready,
            player2Ready: room.player2?.ready
        });
        
        if (room.player1.ready && room.player2 && room.player2.ready) {
            console.log(`[GameHandler] ✅ Both players ready! Stopping deployment timer and starting game in room ${actualRoomId}...`);
            
            // Stop deployment timer since both are ready
            this.stopDeploymentTimer(room);
            
            this.startGame(actualRoomId);
        } else {
            console.log(`[GameHandler] ⏳ Waiting for other player. Emitting player_ready_update...`);
            console.log('[GameHandler] 📢 Emitting to room:', actualRoomId);
            console.log('[GameHandler] Emit data:', {
                player1Ready: room.player1.ready,
                player2Ready: room.player2 ? room.player2.ready : false
            });
            this.io.to(actualRoomId).emit('player_ready_update', {
                player1Ready: room.player1.ready,
                player2Ready: room.player2 ? room.player2.ready : false
            });
        }
    }

    // Start game
    startGame(roomId) {
        console.log(`=== START GAME - Room ${roomId} ===`);
        const room = rooms.get(roomId);
        
        if (!room) {
            console.error(`❌ Room ${roomId} not found!`);
            return;
        }
        
        room.status = 'playing';
        console.log(`Room status set to: playing`);

        // Initialize game state
        const game = {
            roomId,
            player1: {
                ...room.player1,
                characterId: room.player1.characterId || 'character1', // Lưu characterId
                attackedCells: [],
                ships: room.player1.ships.map(s => ({ ...s, hits: 0 }))
            },
            player2: {
                ...room.player2,
                characterId: room.player2.characterId || 'character1', // Lưu characterId
                attackedCells: [],
                ships: room.player2.ships.map(s => ({ ...s, hits: 0 }))
            },
            currentTurn: room.player1.userId,
            startTime: Date.now(),
            turnStartTime: Date.now(),
            turnTimeLimit: 60000 // 60 seconds per turn
        };

        games.set(roomId, game);

        // Start turn timer
        this.startTurnTimer(roomId);

        // Notify both players
        const gameStartData = {
            currentTurn: game.currentTurn,
            player1: { 
                username: game.player1.username, 
                userId: game.player1.userId,
                characterId: game.player1.characterId
            },
            player2: { 
                username: game.player2.username, 
                userId: game.player2.userId,
                characterId: game.player2.characterId
            }
        };
        
        console.log(`📢 Emitting game_started to room ${roomId}:`, gameStartData);
        
        // Emit to room
        this.io.to(roomId).emit('game_started', gameStartData);
        
        // Also emit directly to each socket to ensure delivery
        const player1Socket = Array.from(this.io.sockets.sockets.values()).find(s => s.userId === game.player1.userId);
        const player2Socket = Array.from(this.io.sockets.sockets.values()).find(s => s.userId === game.player2.userId);
        
        if (player1Socket) {
            console.log(`📤 Direct emit game_started to player1 socket ${player1Socket.id}`);
            player1Socket.emit('game_started', gameStartData);
        } else {
            console.log(`❌ Player1 socket not found!`);
        }
        
        if (player2Socket) {
            console.log(`📤 Direct emit game_started to player2 socket ${player2Socket.id}`);
            player2Socket.emit('game_started', gameStartData);
        } else {
            console.log(`❌ Player2 socket not found!`);
        }

        console.log(`✅ Game started in room ${roomId}`);
    }

    // ============VUI LÒNG THAM GIA LẠI TRÒ CHƠI SAU KHI LÀM MỚI ============
    rejoinGame(socket, data) {
        const { roomId, userId } = data;
        
        console.log(`[Rejoin] Player ${userId} attempting to rejoin room ${roomId}`);
        
        // Use helper to find game by code or roomId
        const gameResult = this.findGameByCodeOrId(roomId);
        const roomResult = this.findRoomByCodeOrId(roomId);
        
        if (!gameResult) {
            console.log(`[Rejoin] ❌ Game not found for room ${roomId}`);
            return socket.emit('rejoin_game_failed', { 
                message: 'Game không tồn tại hoặc đã kết thúc' 
            });
        }
        
        const { game, roomId: actualRoomId } = gameResult;
        const room = roomResult ? roomResult.room : null;
        
        // Check if user is part of this game
        const isPlayer1 = game.player1.userId === userId;
        const isPlayer2 = game.player2.userId === userId;
        
        if (!isPlayer1 && !isPlayer2) {
            console.log(`[Rejoin] ❌ User ${userId} is not part of game ${actualRoomId}`);
            return socket.emit('rejoin_game_failed', { 
                message: 'Bạn không phải thành viên của game này' 
            });
        }
        
        // Get player data
        const myPlayer = isPlayer1 ? game.player1 : game.player2;
        const opponent = isPlayer1 ? game.player2 : game.player1;
        
        // *** CLEAR DISCONNECT STATE ***
        if (myPlayer) {
            myPlayer.disconnected = false;
            myPlayer.disconnectedAt = null;
            myPlayer.socketId = socket.id; // Update socket ID
        }
        
        // Also update socket ID in room object
        if (room) {
            if (isPlayer1 && room.player1) {
                room.player1.socketId = socket.id;
            } else if (room.player2) {
                room.player2.socketId = socket.id;
            }
        }
        
        // Clear battle disconnect timer if exists
        if (room && room.battleDisconnectTimer) {
            clearTimeout(room.battleDisconnectTimer);
            room.battleDisconnectTimer = null;
            console.log(`[Rejoin] Cleared battle disconnect timer for room ${actualRoomId}`);
        }
        
        // Update playerSockets mapping
        playerSockets.set(userId, socket.id);
        
        // Re-join socket room
        socket.join(actualRoomId);
        console.log(`[Rejoin] ✅ Socket ${socket.id} rejoined room ${actualRoomId}`);
        
        // Prepare rejoin data
        const rejoinData = {
            roomId: actualRoomId,
            currentTurn: game.currentTurn,
            myBoard: myPlayer.board,
            myShips: myPlayer.ships,
            myAttacks: opponent.attackedCells || [], // Attacks I made (on opponent)
            enemyAttacks: myPlayer.attackedCells || [], // Attacks made on me
            opponent: {
                username: opponent.username,
                characterId: opponent.characterId
            }
        };
        
        console.log(`[Rejoin] Sending rejoin data:`, {
            currentTurn: rejoinData.currentTurn,
            myAttacksCount: rejoinData.myAttacks.length,
            enemyAttacksCount: rejoinData.enemyAttacks.length
        });
        
        socket.emit('rejoin_game_success', rejoinData);
        
        // Notify opponent that player reconnected (clear reconnecting state)
        socket.to(actualRoomId).emit('player_reconnected', {
            username: myPlayer.username,
            userId: userId
        });
        
        console.log(`[Rejoin] ✅ Player ${userId} successfully rejoined game`);
    }

    // Process attack
    attack(socket, data) {
        const { roomId, userId, row, col } = data;
        
        // Validate coordinates
        if (typeof row !== 'number' || typeof col !== 'number') {
            return socket.emit('error', { message: 'Invalid coordinates' });
        }
        
        if (row < 0 || row >= 10 || col < 0 || col >= 10) {
            return socket.emit('error', { message: 'Coordinates out of bounds' });
        }
        
        // Use helper to find game by code or roomId
        const gameResult = this.findGameByCodeOrId(roomId);

        if (!gameResult) {
            return socket.emit('error', { message: 'Game not found' });
        }

        const { game, roomId: actualRoomId } = gameResult;

        // Check if it's player's turn
        if (game.currentTurn !== userId) {
            return socket.emit('error', { message: 'Not your turn' });
        }

        // Determine attacker and defender
        const isPlayer1 = game.player1.userId === userId;
        const attacker = isPlayer1 ? game.player1 : game.player2;
        const defender = isPlayer1 ? game.player2 : game.player1;

        // Process attack
        const result = GameLogic.processAttack(
            defender.board,
            defender.ships,
            row,
            col,
            defender.attackedCells
        );

        if (!result.valid) {
            return socket.emit('error', { message: result.error });
        }

        // Update attacked cells
        defender.attackedCells.push({ row, col, hit: result.hit });

        // Send result to both players
        this.io.to(actualRoomId).emit('attack_result', {
            attacker: attacker.username,
            attackerId: attacker.userId,
            defender: defender.username,
            defenderId: defender.userId,
            row,
            col,
            hit: result.hit,
            sunk: result.sunk,
            shipSunk: result.shipSunk
        });

        // Check game over
        if (GameLogic.isGameOver(defender.ships)) {
            this.endGame(actualRoomId, attacker.userId);
            return;
        }

        // *** LOGIC MỚI: Chỉ chuyển lượt khi bắn TRƯỢT ***
        // Nếu bắn TRÚNG → giữ nguyên lượt, người chơi được bắn tiếp
        // Nếu bắn TRƯỢT → chuyển lượt cho đối thủ
        if (!result.hit) {
            // Bắn trượt → chuyển lượt
            console.log(`🔄 MISS! Chuyển lượt từ ${attacker.username} sang ${defender.username}`);
            game.currentTurn = defender.userId;
            game.turnStartTime = Date.now();
            
            this.io.to(actualRoomId).emit('turn_changed', {
                currentTurn: game.currentTurn,
                currentPlayer: defender.username
            });

            // Restart turn timer
            this.startTurnTimer(actualRoomId);
        } else {
            // Bắn trúng → giữ nguyên lượt, chỉ reset timer
            console.log(`✅ HIT! Giữ nguyên lượt của ${attacker.username} (userId: ${attacker.userId})`);
            game.turnStartTime = Date.now();
            
            // Thông báo vẫn là lượt của người bắn (không đổi lượt)
            this.io.to(actualRoomId).emit('turn_continue', {
                currentTurn: game.currentTurn,
                currentPlayer: attacker.username,
                message: 'Bắn trúng! Bạn được bắn tiếp!'
            });

            // Restart turn timer (vẫn là lượt của người này)
            this.startTurnTimer(actualRoomId);
        }
    }

    // Turn timer
    startTurnTimer(roomId) {
        const game = games.get(roomId);
        if (!game) return;

        // Clear existing timers
        if (game.turnTimer) {
            clearTimeout(game.turnTimer);
        }
        if (game.turnCountdownInterval) {
            clearInterval(game.turnCountdownInterval);
        }

        // Set turn start time and remaining time
        game.turnStartTime = Date.now();
        game.turnTimeRemaining = Math.floor(game.turnTimeLimit / 1000); // 60 seconds

        // Start countdown interval - emit every second
        game.turnCountdownInterval = setInterval(() => {
            game.turnTimeRemaining--;
            
            // Emit timer update to both players
            this.io.to(roomId).emit('battle_timer_update', {
                timeRemaining: game.turnTimeRemaining,
                currentTurn: game.currentTurn
            });

            // Warning at 10 seconds
            if (game.turnTimeRemaining === 10) {
                this.io.to(roomId).emit('battle_timer_warning', {
                    message: '⏰ Còn 10 giây!',
                    timeRemaining: 10
                });
            }

            // Stop interval when time is up (timeout will handle the switch)
            if (game.turnTimeRemaining <= 0) {
                clearInterval(game.turnCountdownInterval);
                game.turnCountdownInterval = null;
            }
        }, 1000);

        // Main timeout - switch turn after 60s
        game.turnTimer = setTimeout(() => {
            // Clear the countdown interval
            if (game.turnCountdownInterval) {
                clearInterval(game.turnCountdownInterval);
                game.turnCountdownInterval = null;
            }

            // Auto switch turn if timeout
            const currentPlayer = game.currentTurn === game.player1.userId ? game.player1 : game.player2;
            const nextPlayer = game.currentTurn === game.player1.userId ? game.player2 : game.player1;

            this.io.to(roomId).emit('turn_timeout', {
                timeoutPlayer: currentPlayer.username
            });

            game.currentTurn = nextPlayer.userId;

            this.io.to(roomId).emit('turn_changed', {
                currentTurn: game.currentTurn,
                currentPlayer: nextPlayer.username
            });

            this.startTurnTimer(roomId);
        }, game.turnTimeLimit);
    }

    // End game
    endGame(roomId, winnerId) {
        const game = games.get(roomId);
        const room = rooms.get(roomId);

        if (!game || !room) return;

        // Clear timer
        if (game.turnTimer) {
            clearTimeout(game.turnTimer);
        }

        const winner = game.player1.userId === winnerId ? game.player1 : game.player2;
        const loser = game.player1.userId === winnerId ? game.player2 : game.player1;

        // Lấy thông tin đầy đủ của players từ room (có isGuest và displayName)
        const player1 = room.player1;
        const player2 = room.player2;

        // Save game to database với snapshot cho guest
        const gameRecord = {
            roomId,
            player1Id: game.player1.userId,
            player1Username: game.player1.username,
            player1IsGuest: player1.isGuest || false,
            player1DisplayName: player1.guestDisplayName || player1.displayName || null,
            player2Id: game.player2.userId,
            player2Username: game.player2.username,
            player2IsGuest: player2.isGuest || false,
            player2DisplayName: player2.guestDisplayName || player2.displayName || null,
            winnerId,
            winnerUsername: winner.username,
            duration: Date.now() - game.startTime,
            startTime: game.startTime,
            endedAt: new Date().toISOString()
        };

        Database.createGame(gameRecord).catch(err => {
            console.error('Error saving game to database:', err);
        });

        // Helper to normalize characterId (index to string format)
        const normalizeCharacterId = (charId) => {
            if (typeof charId === 'number') {
                return `character${charId + 1}`;
            }
            if (typeof charId === 'string' && charId.startsWith('character')) {
                return charId;
            }
            if (typeof charId === 'string' && !isNaN(parseInt(charId))) {
                return `character${parseInt(charId) + 1}`;
            }
            return 'character1';
        };

        // Notify players
        this.io.to(roomId).emit('game_over', {
            winner: winner.username,
            winnerId: winner.userId,
            winnerCharacterId: normalizeCharacterId(winner.characterId),
            loser: loser.username,
            loserId: loser.userId,
            loserCharacterId: normalizeCharacterId(loser.characterId),
            duration: gameRecord.duration
        });

        // Update room status
        room.status = 'finished';

        // Clear all timers
        if (game && game.turnTimer) {
            clearTimeout(game.turnTimer);
        }
        if (game && game.turnCountdownInterval) {
            clearInterval(game.turnCountdownInterval);
        }

        // Clean up after 30 seconds
        setTimeout(() => {
            games.delete(roomId);
            rooms.delete(roomId);
            this.broadcastRoomList();
        }, 30000);

        console.log(`Game ended in room ${roomId}. Winner: ${winner.username}`);
    }

    // Player disconnect - returns true if player is in a game/room (needs grace period)
    handleDisconnect(socket) {
        // Remove from matchmaking queue if present
        this.removeFromQueue(socket.id);
        
        // Find player's room - use socket.userId directly (more reliable than playerSockets lookup)
        let playerRoom = null;
        let playerUserId = socket.userId;

        // If no userId on socket, try to find from playerSockets (fallback)
        if (!playerUserId) {
            for (const [userId, socketId] of playerSockets.entries()) {
                if (socketId === socket.id) {
                    playerUserId = userId;
                    break;
                }
            }
        }

        if (!playerUserId) return false;
        
        // Check if current socket is still the active one for this user
        // If playerSockets has a DIFFERENT socketId, user already reconnected with new socket
        const currentSocketId = playerSockets.get(playerUserId);
        const hasNewSocket = currentSocketId && currentSocketId !== socket.id;
        
        if (hasNewSocket) {
            console.log(`[Disconnect] Old socket ${socket.id} disconnected, user ${playerUserId} already has new socket ${currentSocketId}`);
            // Don't return yet - still need to check if in battle and handle grace period
        }

        for (const [roomId, room] of rooms.entries()) {
            if ((room.player1 && room.player1.userId === playerUserId) || 
                (room.player2 && room.player2.userId === playerUserId)) {
                playerRoom = { roomId, room };
                break;
            }
        }

        if (playerRoom) {
            const { roomId, room } = playerRoom;
            const game = games.get(roomId);
            
            const isHost = room.player1 && room.player1.userId === playerUserId;
            const disconnectedPlayer = room.player1?.userId === playerUserId ? room.player1 : room.player2;
            const otherPlayer = room.player1?.userId === playerUserId ? room.player2 : room.player1;
            
            // If user has new socket and NOT in active battle, just return (reconnecting)
            if (hasNewSocket && room.status !== 'playing') {
                return true; // User reconnected, don't cleanup for non-battle states
            }
            
            // Include 'preparing' and 'deploying' states for grace period during page transitions
            const needsGracePeriod = ['waiting', 'character_selection', 'preparing', 'deploying'].includes(room.status);
            
            // ============ BATTLE DISCONNECT - 10s GRACE PERIOD ============
            if (game && room.status === 'playing') {
                // Check if the new socket has actually joined THIS room
                // Having a new socket doesn't mean they rejoined the game - they could be on hub.html
                let newSocketInRoom = false;
                if (hasNewSocket) {
                    const newSocketId = playerSockets.get(playerUserId);
                    const roomSockets = this.io.sockets.adapter.rooms.get(roomId);
                    newSocketInRoom = roomSockets && roomSockets.has(newSocketId);
                    
                    if (newSocketInRoom && disconnectedPlayer && !disconnectedPlayer.disconnected) {
                        console.log(`[Battle Disconnect] Player ${playerUserId} has new socket IN ROOM and already reconnected, skipping countdown`);
                        return true;
                    } else if (!newSocketInRoom) {
                        console.log(`[Battle Disconnect] Player ${playerUserId} has new socket but NOT in room ${roomId} - starting countdown`);
                    }
                }
                
                console.log(`[Battle Disconnect] Player ${disconnectedPlayer?.username} disconnected during battle, starting 10s grace period...`);
                
                // Mark player as disconnected
                if (disconnectedPlayer) {
                    disconnectedPlayer.disconnected = true;
                    disconnectedPlayer.disconnectedAt = Date.now();
                }
                
                // Notify opponent that player is reconnecting
                this.io.to(roomId).emit('player_reconnecting', {
                    username: disconnectedPlayer?.username,
                    userId: playerUserId,
                    gracePeriod: 10 // seconds
                });
                
                // Start 10s countdown
                if (!room.battleDisconnectTimer) {
                    room.battleDisconnectTimer = setTimeout(() => {
                        const currentRoom = rooms.get(roomId);
                        const currentGame = games.get(roomId);
                        if (!currentRoom || !currentGame) return;
                        
                        // Check if player reconnected
                        const player = currentRoom.player1?.userId === playerUserId ? currentRoom.player1 : 
                                      currentRoom.player2?.userId === playerUserId ? currentRoom.player2 : null;
                        
                        if (player && !player.disconnected) {
                            console.log(`[Battle Disconnect] Player ${playerUserId} reconnected within grace period`);
                            return;
                        }
                        
                        console.log(`[Battle Disconnect] Player ${playerUserId} did not reconnect within 10s, opponent wins!`);
                        
                        // Player didn't reconnect - opponent wins
                        const winner = currentRoom.player1?.userId === playerUserId ? currentRoom.player2 : currentRoom.player1;
                        
                        if (winner) {
                            // Notify about disconnect timeout
                            this.io.to(roomId).emit('player_disconnect_timeout', {
                                disconnectedPlayer: disconnectedPlayer?.username,
                                winner: winner.username,
                                message: `${disconnectedPlayer?.username} đã mất kết nối quá 10 giây!`
                            });
                            
                            // End game with winner
                            this.endGame(roomId, winner.userId);
                        }
                        
                        currentRoom.battleDisconnectTimer = null;
                    }, 10000); // 10 second grace period for battle
                }
                
                return true; // Player is in battle, needs grace period
            }
            
            // Handle lobby/preparation disconnections with delay (allow page navigation reconnect)
            if (needsGracePeriod) {
                console.log(`[Disconnect] Player ${playerUserId} disconnected (status: ${room.status}), waiting 3s for reconnect...`);
                
                // Set a reconnection grace period
                if (!room.disconnectTimer) {
                    room.disconnectTimer = setTimeout(() => {
                        // Check if player is still disconnected after 3 seconds
                        const currentRoom = rooms.get(roomId);
                        if (!currentRoom) return; // Room already deleted
                        
                        // Check if player reconnected (socketId updated)
                        const player = currentRoom.player1?.userId === playerUserId ? currentRoom.player1 : 
                                      currentRoom.player2?.userId === playerUserId ? currentRoom.player2 : null;
                        
                        if (player && playerSockets.get(player.userId) !== socket.id) {
                            console.log(`[Disconnect] Player ${playerUserId} reconnected, keeping room`);
                            return; // Player reconnected with new socket
                        }
                        
                        console.log(`[Disconnect] Player ${playerUserId} did not reconnect, disbanding room`);
                        
                        // Still disconnected, proceed with cleanup
                        if (isHost) {
                            this.disbandRoom(roomId, 'Host disconnected');
                        } else if (currentRoom.isPrivate) {
                            this.resetPrivateToWaiting(roomId, currentRoom, 'Player 2 disconnected');
                        } else {
                            this.disbandRoom(roomId, 'Player disconnected');
                        }
                        
                        currentRoom.disconnectTimer = null;
                    }, 3000); // 3 second grace period for page navigation
                }
                
                return true; // Player is in lobby/preparation, needs grace period
            }

            // Handle immediate disconnection for other states
            if (game) {
                this.io.to(roomId).emit('player_disconnected', {
                    message: 'Opponent disconnected'
                });

                if (otherPlayer) {
                    this.endGame(roomId, otherPlayer.userId);
                }
            }

            // Clean up
            games.delete(roomId);
            rooms.delete(roomId);
            playerSockets.delete(playerUserId);
            this.broadcastRoomList();
            
            console.log(`[Disconnect] Cleaned up room ${roomId} (game was active)`);
            return false; // Room cleaned up, no grace period needed
        }
        
        return false; // Player not in any room
    }

    // Broadcast room list to all clients (chỉ hiển thị public rooms)
    broadcastRoomList() {
        const availableRooms = Array.from(rooms.values())
            .filter(room => room.status === 'waiting' && !room.isPrivate) // Chỉ public rooms
            .map(room => ({
                id: room.id,
                player1: room.player1.username,
                createdAt: room.createdAt
            }));

        this.io.emit('room_list', { rooms: availableRooms });
    }

    // ============ QUICK PLAY QUEUE ============
    //=========== Hàm chơi ngay  ============
    
    // Join matchmaking queue
    joinQueue(socket, data) {
        const { userId, username } = data;
        
        // Check if already in queue
        const existingIndex = matchmakingQueue.findIndex(p => p.userId === userId);
        if (existingIndex !== -1) {
            return socket.emit('queue:error', { message: 'Already in queue' });
        }
        
        // Check if there's someone else in queue
        if (matchmakingQueue.length > 0) {
            // Match found! Pop first player from queue
            const opponent = matchmakingQueue.shift();
            
            // Create public room and join both players
            const roomId = this.generateRoomId();
            const room = {
                id: roomId,
                code: null, // Public room has no code
                isPrivate: false,
                player1: {
                    userId: opponent.userId,
                    username: opponent.username,
                    socketId: opponent.socketId,
                    ready: false,
                    characterId: null,
                    characterLocked: false,
                    isGuest: opponent.isGuest || false,
                    guestDisplayName: opponent.guestDisplayName || null
                },
                player2: {
                    userId,
                    username,
                    socketId: socket.id,
                    ready: false,
                    characterId: null,
                    characterLocked: false,
                    isGuest: socket.isGuest || false,
                    guestDisplayName: socket.guestName || null
                },
                status: 'character_selection',
                characterSelectionStartTime: Date.now(),
                createdAt: Date.now()
            };
            
            rooms.set(roomId, room);
            playerSockets.set(opponent.userId, opponent.socketId);
            playerSockets.set(userId, socket.id);
            
            // Get opponent socket
            const opponentSocket = this.io.sockets.sockets.get(opponent.socketId);
            
            // Join both to room
            if (opponentSocket) {
                opponentSocket.join(roomId);
            }
            socket.join(roomId);
            
            // Start 60s countdown for public room (both players joined)
            this.startLobbyCountdown(roomId, room);
            
            // Notify both players - match found
            this.io.to(roomId).emit('match:found', {
                room: this.sanitizeRoom(room),
                characterSelectionStartTime: room.characterSelectionStartTime
            });
            
            console.log(`[Queue] Match found! ${opponent.username} vs ${username} in room ${roomId}`);
        } else {
            // No one in queue, add current player
            matchmakingQueue.push({
                socketId: socket.id,
                userId,
                username,
                isGuest: socket.isGuest || false,
                guestDisplayName: socket.guestName || null,
                queuedAt: Date.now()
            });
            
            socket.emit('queue:waiting', { position: matchmakingQueue.length });
            console.log(`[Queue] ${username} joined queue (position: ${matchmakingQueue.length})`);
        }
    }
    
    //==============HỦY TÌM========================
    cancelQueue(socket, data) {
        const { userId } = data;
        const index = matchmakingQueue.findIndex(p => p.userId === userId);
        
        if (index !== -1) {
            matchmakingQueue.splice(index, 1);
            // Emit both events for backwards compatibility
            socket.emit('queue:cancelled');
            socket.emit('queue:left');
            console.log(`[Queue] ${data.username || 'User'} cancelled queue`);
        }
    }
    
    // Remove from queue on disconnect
    removeFromQueue(socketId) {
        const index = matchmakingQueue.findIndex(p => p.socketId === socketId);
        if (index !== -1) {
            const player = matchmakingQueue.splice(index, 1)[0];
            console.log(`[Queue] ${player.username} removed from queue (disconnect)`);
        }
    }
    
    // ============ PRIVATE ROOM ============ Đạt
    //============= Tạo phòng riêng ============
    
    // Create private room
    createPrivateRoom(socket, data) {
        const { userId, username } = data;
        
        // Kiểm tra xem người dùng đã ở trong phòng chưa.
        let oldRoomId = null;
        for (const [rid, r] of rooms.entries()) {
            if ((r.player1 && r.player1.userId === userId) || (r.player2 && r.player2.userId === userId)) {
                oldRoomId = rid;
                break;
            }
        }
        
        // Nếu phòng cũ vẫn còn, hãy giữ nguyên.
        if (oldRoomId) {
            const oldRoom = rooms.get(oldRoomId);
            socket.leave(oldRoomId);
            
            if (oldRoom.player1 && oldRoom.player1.userId === userId) {
                rooms.delete(oldRoomId);
            } else if (oldRoom.player2 && oldRoom.player2.userId === userId) {
                oldRoom.player2 = null;
                oldRoom.status = 'waiting';
            }
            
            console.log(`[Private] User ${username} left old room ${oldRoomId}`);
        }
        
        const roomId = this.generateRoomId();
        const roomCode = this.generateRoomCode();
        
        const room = {
            id: roomId,
            code: roomCode,
            isPrivate: true,
            player1: {
                userId,
                username,
                socketId: socket.id,
                ready: false,
                characterId: null,
                characterLocked: false,
                isGuest: socket.isGuest || false,
                guestDisplayName: socket.guestName || null
            },
            player2: null,
            status: 'waiting',
            createdAt: Date.now()
        };
        
        rooms.set(roomId, room);
        playerSockets.set(userId, socket.id);
        socket.join(roomId);
        
        socket.emit('room:created', { 
            roomId, 
            roomCode, 
            room: this.sanitizeRoom(room),
            isPrivate: true
        });
        
        console.log(`[Private] Room ${roomId} (code: ${roomCode}) created by ${username}, total rooms: ${rooms.size}`);
    }
    //================ Tham gia phòng riêng ==============
    // Tham gia phòng riêng bằng mã
    joinPrivateRoom(socket, data) { //nhập code vô server tìm phòng
        const { code, userId, username } = data;
        
        if (!code || typeof code !== 'string') {
            return socket.emit('room:error', { message: 'Invalid room code' });
        }
        
        const roomCode = code.trim().toUpperCase();
        
        // Tìm phòng theo mã
        let targetRoom = null;
        let targetRoomId = null;
        
        for (const [rid, r] of rooms.entries()) {
            if (r.code === roomCode && r.isPrivate) {
                targetRoom = r;
                targetRoomId = rid;
                break;
            }
        }
        
        if (!targetRoom) {
            return socket.emit('room:error', { message: 'Room not found' });
        }
        
        if (targetRoom.status !== 'waiting') {
            return socket.emit('room:error', { message: 'Room is not available' });
        }
        
        if (targetRoom.player2) {
            return socket.emit('room:error', { message: 'Room is full' });
        }
        
        if (targetRoom.player1.userId === userId) {
            return socket.emit('room:error', { message: 'You are already in this room' });
        }
        
        // Nếu phòng cũ vẫn còn, hãy giữ nguyên.
        let oldRoomId = null;
        for (const [rid, r] of rooms.entries()) {
            if (rid !== targetRoomId && ((r.player1 && r.player1.userId === userId) || (r.player2 && r.player2.userId === userId))) {
                oldRoomId = rid;
                break;
            }
        }
        
        if (oldRoomId) {
            const oldRoom = rooms.get(oldRoomId);
            socket.leave(oldRoomId);
            
            if (oldRoom.player1 && oldRoom.player1.userId === userId) {
                rooms.delete(oldRoomId);
            } else if (oldRoom.player2 && oldRoom.player2.userId === userId) {
                oldRoom.player2 = null;
                oldRoom.status = 'waiting';
            }
        }
        
        // Join room
        targetRoom.player2 = {
            userId,
            username,
            socketId: socket.id,
            ready: false,
            characterId: null,
            characterLocked: false,
            isGuest: socket.isGuest || false,
            guestDisplayName: socket.guestName || null
        };
        targetRoom.status = 'character_selection';
        targetRoom.characterSelectionStartTime = Date.now();
        
        playerSockets.set(userId, socket.id);
        socket.join(targetRoomId);
        
        // Bắt đầu đếm ngược 60 giây để vào phòng riêng (người chơi 2 vừa tham gia)
        this.startLobbyCountdown(targetRoomId, targetRoom);
        
        // Thông báo cho cả hai người chơi - phát ra CẢ HAI sự kiện để đảm bảo tính tương thích
        this.io.to(targetRoomId).emit('player_joined', {
            room: this.sanitizeRoom(targetRoom),
            characterSelectionStartTime: targetRoom.characterSelectionStartTime
        });
        this.io.to(targetRoomId).emit('room:playerJoined', {
            room: this.sanitizeRoom(targetRoom),
            joinedUserId: userId
        });
        
        console.log(`[Private] ${username} joined room ${targetRoomId} (code: ${roomCode})`);
    }

    // Yêu cầu thông tin phòng (cho trang sảnh khi được 
    // chuyển hướng sau khi tạo/tham gia)
    //==========hàm lấy thông tin phòng===========
    requestRoomInfo(socket, data) {
        const { roomCode, userId, username } = data;
        
        if (!roomCode) {
            return socket.emit('room:error', { message: 'Room code is required' });
        }
        
        // Tìm phòng theo mã hoặc ID
        let targetRoom = null;
        let targetRoomId = null;
        
        // Thử tìm theo mã trước
        for (const [rid, r] of rooms.entries()) {
            if (r.code === roomCode || rid === roomCode) {
                targetRoom = r;
                targetRoomId = rid;
                break;
            }
        }
        
        if (!targetRoom) {
            console.log(`[Lobby] Room not found for code: ${roomCode}, total rooms: ${rooms.size}`);
            return socket.emit('room:error', { message: 'Room not found or expired', code: 'ROOM_NOT_FOUND' });
        }
        
        // Kiểm tra xem người dùng có ở trong phòng này không.
        const isPlayer1 = targetRoom.player1 && targetRoom.player1.userId === userId;
        const isPlayer2 = targetRoom.player2 && targetRoom.player2.userId === userId;
        
        if (!isPlayer1 && !isPlayer2) {
            console.log(`[Lobby] User ${username} not in room ${targetRoomId}`);
            return socket.emit('room:error', { message: 'You are not in this room' });
        }
        
        // Cập nhật ID socket để kết nối lại 
        // (quan trọng cho việc điều hướng giữa các trang)
        if (isPlayer1) {
            targetRoom.player1.socketId = socket.id;
            // Xóa cờ ngắt kết nối nếu đã bị ngắt kết nối.
            if (targetRoom.player1.disconnected) {
                targetRoom.player1.disconnected = false;
                targetRoom.player1.disconnectedAt = null;
                console.log(`[Lobby] Cleared disconnect flag for player1 ${username}`);
            }
        } else if (isPlayer2) {
            targetRoom.player2.socketId = socket.id;
            // Xóa cờ ngắt kết nối nếu đã bị ngắt kết nối.
            if (targetRoom.player2.disconnected) {
                targetRoom.player2.disconnected = false;
                targetRoom.player2.disconnectedAt = null;
                console.log(`[Lobby] Cleared disconnect flag for player2 ${username}`);
            }
        }
        
        // Xóa bộ đếm thời gian ngắt kết nối trận đấu nếu có (người chơi đã kết nối lại)
        if (targetRoom.battleDisconnectTimer) {
            clearTimeout(targetRoom.battleDisconnectTimer);
            targetRoom.battleDisconnectTimer = null;
            console.log(`[Lobby] Cleared battle disconnect timer for room ${targetRoomId}`);
            
            // Thông báo cho đối thủ rằng người chơi đã kết nối lại.
            socket.to(targetRoomId).emit('player_reconnected', {
                username: username,
                userId: userId
            });
        }
        
        // Cập nhật ID socket để kết nối lại 
        playerSockets.set(userId, socket.id);
        
        // Người dùng đã ở trong phòng, chỉ cần gửi thông tin phòng.
        socket.join(targetRoomId); // Hãy đảm bảo ổ cắm điện nằm trong phòng.
        
        socket.emit('room:joined', {
            room: this.sanitizeRoom(targetRoom),
            roomId: targetRoomId
        });
        
        console.log(`[Lobby] ${username} requested room info for ${targetRoomId} (code: ${roomCode}), socketId updated`);
    }

    // Người chơi sảnh sẵn sàng (trước khi trò chơi bắt đầu - 
    // chỉ đánh dấu người chơi là sẵn sàng trong sảnh)
    //===========Hàm người chơi sảnh chờ sẵn sàng===========
    lobbyPlayerReady(socket, data) {
        const { roomCode, userId, username } = data;
        
        if (!roomCode) {
            return socket.emit('room:error', { message: 'Room code is required' });
        }
        
        // Tìm phòng theo mã
        let targetRoom = null;
        let targetRoomId = null;
        
        for (const [rid, r] of rooms.entries()) {
            if (r.code === roomCode || rid === roomCode) {
                targetRoom = r;
                targetRoomId = rid;
                break;
            }
        }
        
        if (!targetRoom) {
            return socket.emit('room:error', { message: 'Room not found' });
        }
        
        // Đánh dấu người chơi đã sẵn sàng trong sảnh chờ
        if (targetRoom.player1 && targetRoom.player1.userId === userId) {
            targetRoom.player1.lobbyReady = true;
        } else if (targetRoom.player2 && targetRoom.player2.userId === userId) {
            targetRoom.player2.lobbyReady = true;
        }
        
        // Thông báo cho phòng về trạng thái sẵn sàng
        this.io.to(targetRoomId).emit('lobby:playerReady', {
            userId,
            username
        });
        
        console.log(`[Lobby] ${username} is ready in room ${targetRoomId}`);
        
        // Nếu cả hai người chơi đã sẵn sàng, hãy chuyển sang chế độ chơi.
        if (targetRoom.player1 && targetRoom.player2 && 
            targetRoom.player1.lobbyReady && targetRoom.player2.lobbyReady) {
            
            console.log(`[Lobby] Both players ready in room ${targetRoomId}, starting game transition`);
            
            // Xóa bộ đếm ngược vì cả hai đều đã sẵn sàng
            this.clearLobbyCountdown(targetRoom);
            
            // === BẮT ĐẦU HẸN GIỜ TRIỂN KHAI (120 giây) ===
            targetRoom.status = 'deploying';
            this.startDeploymentTimer(targetRoomId, targetRoom);
            
            // Thông báo cho cả hai người chơi để bắt đầu trò chơi
            this.io.to(targetRoomId).emit('lobby:bothReady', {
                message: 'Both players are ready! Starting game...'
            });
        }
    }
    
    // Tham gia phòng chơi game (khi truy cập vào game.html)
    joinGameRoom(socket, data) {
        const { roomCode, userId, username } = data;
        
        console.log(`[GameHandler] joinGameRoom - userId: ${userId}, roomCode: ${roomCode}`);
        
        if (!roomCode) {
            return socket.emit('room:error', { message: 'Room code is required' });
        }
        
        // Tìm phòng theo mã (cho phòng riêng) hoặc theo id (cho trận đấu nhanh)
        let targetRoom = null;
        let targetRoomId = null;
        
        console.log(`[GameHandler] Searching in ${rooms.size} rooms...`);
        
        for (const [rid, r] of rooms.entries()) {
            console.log(`[GameHandler] Checking room - rid: ${rid}, code: ${r.code}, isPrivate: ${r.isPrivate}`);
            if (r.code === roomCode || rid === roomCode) {
                targetRoom = r;
                targetRoomId = rid;
                console.log(`[GameHandler] ✅ Found room: ${rid}`);
                break;
            }
        }
        
        if (!targetRoom) {
            console.error(`[GameHandler] ❌ Room not found: ${roomCode}`);
            console.error(`[GameHandler] Available rooms:`, Array.from(rooms.keys()));
            return socket.emit('room:error', { message: 'Room not found' });
        }
        
        // Join the socket room
        socket.join(targetRoomId);
        console.log(`[GameHandler] ✅ Socket ${socket.id} joined room ${targetRoomId}`);
        
        // Gửi ID phòng thực tế trở lại cho máy khách để trò chuyện/webrtc.
        socket.emit('room:actualRoomId', {
            roomCode: roomCode,
            actualRoomId: targetRoomId
        });
        
        // Gửi trạng thái sẵn sàng hiện tại cho người chơi đang tham gia
        socket.emit('player_ready_update', {
            player1Ready: targetRoom.player1?.ready || false,
            player2Ready: targetRoom.player2?.ready || false
        });
        
        console.log(`[GameHandler] Sent initial ready status to ${username}`);
    }
    
    //=========== Thay đổi nhân vật ============
    //Nhân vật trong sảnh chờ đã thay đổi (cập nhật thời gian thực cho đối thủ)
    lobbyCharacterChanged(socket, data) {
        const { roomCode, characterIndex, userId } = data;
        
        if (!roomCode) {
            return socket.emit('room:error', { 
                message: 'Room code is required',
                code: 'MISSING_ROOM_CODE'
            });
        }
        
        // Tìm phòng theo mã số HOẶC theo ID phòng (đối với phòng công cộng)
        let targetRoomId = null;
        let targetRoom = null;
        for (const [rid, room] of rooms.entries()) {
            // Hỗ trợ cả phòng riêng (room.code) và phòng công cộng (rid)
            if (room.code === roomCode || rid === roomCode) {
                targetRoomId = rid;
                targetRoom = room;
                break;
            }
        }
        
        if (!targetRoom) {
            console.log(`[Lobby] Room ${roomCode} not found for character change`);
            return socket.emit('room:error', { 
                message: 'Room not found',
                code: 'ROOM_NOT_FOUND'
            });
        }
        
        // Update character in room
        if (targetRoom.player1 && targetRoom.player1.userId === userId) {
            targetRoom.player1.characterId = characterIndex;
        } else if (targetRoom.player2 && targetRoom.player2.userId === userId) {
            targetRoom.player2.characterId = characterIndex;
        }
        
        // Notify opponent only (not the sender)
        socket.to(targetRoomId).emit('lobby:opponentCharacterChanged', {
            characterIndex
        });
        
        // Also emit room:updated for UI sync
        this.emitRoomUpdated(targetRoomId);
        
        console.log(`[Lobby] Character changed in room ${roomCode} to index ${characterIndex}`);
    }

    // Helper functions
    generateRoomId() {
        return 'room_' + Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
    }

    generateGameId() {
        return 'game_' + Date.now().toString(36) + Math.random().toString(36).substr(2, 5);
    }

    // === HẸN GIỜ TRIỂN KHAI (CHIA SẺ CHO CẢ HAI NGƯỜI CHƠI) ===
    startDeploymentTimer(roomId, room) {
        // Kiểm tra an toàn - chỉ bắt đầu khi cả hai người chơi đều có mặt.
        if (!room.player1 || !room.player2) {
            console.error(`[Deployment Timer] ❌ Cannot start timer - missing player(s) in room ${roomId}`);
            console.log(`[Deployment Timer] Player1: ${room.player1?.username || 'null'}, Player2: ${room.player2?.username || 'null'}`);
            return;
        }
        
        const DEPLOYMENT_DURATION = 120; // 120 seconds
        
        // Xóa mọi bộ hẹn giờ hiện có
        if (room.deploymentTimerInterval) {
            clearInterval(room.deploymentTimerInterval);
        }
        
        // Đặt thời gian kết thúc
        room.deploymentEndTime = Date.now() + (DEPLOYMENT_DURATION * 1000);
        room.deploymentTimeRemaining = DEPLOYMENT_DURATION;
        
        console.log(`[Deployment Timer] ⏰ Starting SHARED deployment timer for room ${roomId}: ${DEPLOYMENT_DURATION}s`);
        
        // Phát ra bộ đếm thời gian ban đầu
        this.io.to(roomId).emit('deployment_timer_update', {
            timeRemaining: DEPLOYMENT_DURATION,
            endTime: room.deploymentEndTime
        });
        
        // Cập nhật đồng hồ mỗi giây
        room.deploymentTimerInterval = setInterval(() => {
            const now = Date.now();
            const remainingMs = room.deploymentEndTime - now;
            room.deploymentTimeRemaining = Math.max(0, Math.ceil(remainingMs / 1000));
            
            // Phát ra cho cả hai khách hàng
            this.io.to(roomId).emit('deployment_timer_update', {
                timeRemaining: room.deploymentTimeRemaining
            });
            
            // Kiểm tra xem đã hết giờ chưa
            if (room.deploymentTimeRemaining <= 0) {
                console.log(`[Deployment Timer] ⏰ Time's up for room ${roomId}!`);
                this.handleDeploymentTimeout(roomId, room);
            }
            
            // Cảnh báo lúc 10 giây
            if (room.deploymentTimeRemaining === 10) {
                this.io.to(roomId).emit('deployment_timer_warning', {
                    message: 'Only 10 seconds remaining!'
                });
            }
        }, 1000);
    }
    
    stopDeploymentTimer(room) {
        if (room.deploymentTimerInterval) {
            clearInterval(room.deploymentTimerInterval);
            room.deploymentTimerInterval = null;
            console.log(`[Deployment Timer] ⏹️ Timer stopped`);
        }
    }
    
    handleDeploymentTimeout(roomId, room) {
        this.stopDeploymentTimer(room);
        
        console.log(`[Deployment Timer] 🤖 Auto-readying players who are not ready...`);
        
        // Tự động chuẩn bị cho bất kỳ người chơi nào chưa sẵn sàng
        let autoReadyCount = 0;
        
        if (room.player1 && !room.player1.ready) {
            console.log(`[Deployment Timer] Auto-readying ${room.player1.username}`);
           // Tạo vị trí đặt tàu ngẫu nhiên cho người chơi 1
            room.player1.ships = this.generateRandomShips();
            room.player1.board = this.generateBoardFromShips(room.player1.ships);
            room.player1.ready = true;
            autoReadyCount++;
            
            // Thông báo cho người chơi 1
            const player1Socket = this.io.sockets.sockets.get(room.player1.socketId);
            if (player1Socket) {
                player1Socket.emit('deployment_auto_ready', {
                    message: 'Time\'s up! Your ships have been placed automatically.',
                    ships: room.player1.ships
                });
            }
        }
        
        if (room.player2 && !room.player2.ready) {
            console.log(`[Deployment Timer] Auto-readying ${room.player2.username}`);
           // Tạo vị trí đặt tàu ngẫu nhiên cho người chơi 2
            room.player2.ships = this.generateRandomShips();
            room.player2.board = this.generateBoardFromShips(room.player2.ships);
            room.player2.ready = true;
            autoReadyCount++;
            
            // Thông báo cho người chơi 2
            const player2Socket = this.io.sockets.sockets.get(room.player2.socketId);
            if (player2Socket) {
                player2Socket.emit('deployment_auto_ready', {
                    message: 'Time\'s up! Your ships have been placed automatically.',
                    ships: room.player2.ships
                });
            }
        }
        
        console.log(`[Deployment Timer] Auto-readied ${autoReadyCount} player(s)`);
        
       // Nếu cả hai người chơi đều có mặt và đã sẵn sàng, hãy bắt đầu trò chơi.
        if (room.player1 && room.player2 && room.player1.ready && room.player2.ready) {
            console.log(`[Deployment Timer] Both players ready after timeout, starting game...`);
            this.startGame(roomId); //=====Hàm bắt đầu game
        } else if (!room.player2) {
           // Phòng riêng đang chờ người chơi 2 - chưa bắt đầu trò chơi
            console.log(`[Deployment Timer] Waiting for player2 to join private room ${roomId}`);
         // Dừng giai đoạn triển khai vì chỉ có 1 người chơi
            room.phase = 'waiting';
        }
    }
    
    generateRandomShips() {
// TODO: Triển khai logic đặt tàu ngẫu nhiên
// Hiện tại, trả về phần giữ chỗ
        const ships = SHIPS.map(ship => ({
            name: ship.name,
            size: ship.size,
            positions: [] //Sẽ được điền ngẫu nhiên vào các vị trí
        }));
        return ships;
    }
    
    generateBoardFromShips(ships) {
        // Việc cần làm: Tạo bàn cờ 10x10 từ vị trí của các con tàu
        const board = Array(10).fill(null).map(() => Array(10).fill(null));
        // Điền tên các con tàu vào bảng theo vị trí của chúng
        return board;
    }
}

module.exports = GameHandler;