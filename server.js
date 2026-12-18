const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const path = require("path");

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, "public")));

let rooms = {};

function isValidColor(color) {
  return color === 1 || color === 2;
}

function sanitizeText(value, maxLen = 32) {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function getRoomCounts(room) {
  if (!room || !room.board) return { whiteLeft: 12, blackLeft: 12 };
  let whiteLeft = 0;
  let blackLeft = 0;
  for (const row of room.board) {
    for (const cell of row) {
      if (cell.type === 1) whiteLeft++;
      if (cell.type === 2) blackLeft++;
    }
  }
  return { whiteLeft, blackLeft };
}

function broadcastLobbyUpdate() {
  const openRooms = Object.keys(rooms)
    .filter((id) => rooms[id].status === "waiting")
    .map((id) => {
      const host = rooms[id].players[1] || rooms[id].players[2];
      return {
        id,
        hostName: host ? host.name : "Player",
        hostColor: rooms[id].players[1] ? "White" : "Black",
      };
    });
  io.to("lobby").emit("lobbyUpdate", openRooms);
}

setInterval(() => {
  for (const roomId of Object.keys(rooms)) {
    const room = rooms[roomId];
    if (!room || room.status !== "playing") continue;

    const p1Connected = Boolean(room.players[1] && room.players[1].connected);
    const p2Connected = Boolean(room.players[2] && room.players[2].connected);

    if (!p1Connected || !p2Connected) {
      room.timers.disconnectTimeLeft = Math.max(0, room.timers.disconnectTimeLeft - 1);
      if (room.timers.disconnectTimeLeft <= 0) {
        const winner = p1Connected ? 1 : 2;
        endGame(roomId, winner, "Opponent Abandoned");
        continue;
      }
    } else {
      room.timers.turnTimeLeft = Math.max(0, room.timers.turnTimeLeft - 1);
      if (room.timers.turnTimeLeft <= 0) {
        const winner = room.turn === 1 ? 2 : 1;
        endGame(roomId, winner, "Time Out");
        continue;
      }
    }

    io.to(roomId).emit("timerTick", room.timers);
  }
}, 1000);

function endGame(roomId, winningColor, reason) {
  const room = rooms[roomId];
  if (!room || room.status === "ended") return;

  room.status = "ended";
  room.totalGamesPlayed++;

  if (winningColor === 1) room.score.white++;
  if (winningColor === 2) room.score.black++;

  io.to(roomId).emit("gameOver", {
    winner: winningColor,
    reason,
    score: room.score,
    totalGamesPlayed: room.totalGamesPlayed,
  });
}

io.on("connection", (socket) => {
  socket.join("lobby");
  broadcastLobbyUpdate();

  socket.on("joinGame", (data = {}) => {
    const roomId = sanitizeText(data.roomId, 32).toLowerCase();
    const playerName = sanitizeText(data.playerName, 24);
    const playerToken = sanitizeText(data.playerToken, 64);
    const color = Number(data.color);

    if (!roomId || !playerName || !isValidColor(color)) {
      socket.emit("joinError", "Room name, your name, and a valid color are required.");
      return;
    }

    if (!rooms[roomId]) {
      rooms[roomId] = {
        status: "waiting",
        turn: 1,
        board: null,
        lastMove: null,
        score: { white: 0, black: 0 },
        totalGamesPlayed: 0,
        players: { 1: null, 2: null },
        timers: { turnTimeLeft: 120, disconnectTimeLeft: 180 },
      };
      rooms[roomId].players[color] = {
        name: playerName,
        token: playerToken,
        connected: true,
        socketId: socket.id,
      };

      socket.leave("lobby");
      socket.join(roomId);
      socket.roomId = roomId;
      socket.color = color;

      socket.emit("initGame", { status: "waiting", color, counts: getRoomCounts(rooms[roomId]) });
      broadcastLobbyUpdate();
      return;
    }

    const room = rooms[roomId];

    if (room.players[color] !== null) {
      const existing = room.players[color];
      const sameIdentity =
        existing.name === playerName || (playerToken && existing.token && existing.token === playerToken);

      if (sameIdentity) {
        existing.name = playerName;
        existing.connected = true;
        existing.socketId = socket.id;
        room.timers.disconnectTimeLeft = 180;

        socket.leave("lobby");
        socket.join(roomId);
        socket.roomId = roomId;
        socket.color = color;

        socket.emit("initGame", {
          status: room.status,
          color,
          board: room.board,
          turn: room.turn,
          lastMove: room.lastMove,
          counts: getRoomCounts(room),
        });

        if (room.status === "playing") {
          io.to(roomId).emit("systemMessage", `${playerName} reconnected.`);
        }
      } else {
        socket.emit("joinError", "That color is already taken by another player.");
      }
      return;
    }

    if (room.status === "waiting") {
      const opponentColor = color === 1 ? 2 : 1;
      if (room.players[opponentColor] && room.players[opponentColor].name === playerName) {
        socket.emit("joinError", "Name already used by the opponent. Choose a different name.");
        return;
      }

      room.players[color] = {
        name: playerName,
        token: playerToken,
        connected: true,
        socketId: socket.id,
      };
      room.status = "playing";

      socket.leave("lobby");
      socket.join(roomId);
      socket.roomId = roomId;
      socket.color = color;

      socket.emit("initGame", {
        status: "playing",
        color,
        board: room.board,
        turn: room.turn,
        lastMove: room.lastMove,
        counts: getRoomCounts(room),
      });
      io.to(roomId).emit("startGame", { turn: 1 });
      broadcastLobbyUpdate();
      return;
    }

    socket.emit("joinError", "Room is currently in progress or full.");
  });

  socket.on("initialBoardSync", (data = {}) => {
    const room = rooms[data.roomId];
    if (room && Array.isArray(data.board) && !room.board) {
      room.board = data.board;
    }
  });

  socket.on("makeMove", (data = {}) => {
    const room = rooms[socket.roomId];
    if (!room || room.status !== "playing" || room.turn !== socket.color) return;

    const { moveData, newBoard } = data;
    if (!moveData || !Array.isArray(newBoard)) return;

    room.turn = moveData.nextTurn === 1 || moveData.nextTurn === 2 ? moveData.nextTurn : room.turn;
    room.board = newBoard;
    room.lastMove = {
      r1: moveData.r1,
      c1: moveData.c1,
      r2: moveData.r2,
      c2: moveData.c2,
    };

    if (room.turn !== socket.color) {
      room.timers.turnTimeLeft = 120;
    }

    io.to(socket.roomId).emit("syncMove", {
      moveData,
      nextTurn: room.turn,
      newBoard: room.board,
      lastMove: room.lastMove,
      counts: getRoomCounts(room),
    });
  });

  socket.on("manualEndGame", () => {
    const room = rooms[socket.roomId];
    if (room && room.status === "playing" && isValidColor(socket.color)) {
      const winner = socket.color === 1 ? 2 : 1;
      endGame(socket.roomId, winner, "Opponent Surrendered");
    }
  });

  socket.on("gameLost", () => {
    const room = rooms[socket.roomId];
    if (room && room.status === "playing" && isValidColor(socket.color)) {
      const winner = socket.color === 1 ? 2 : 1;
      endGame(socket.roomId, winner, "No valid moves left");
    }
  });

  socket.on("playAgain", () => {
    const room = rooms[socket.roomId];
    if (room && room.status === "ended") {
      room.status = "playing";
      room.turn = 1;
      room.board = null;
      room.timers.turnTimeLeft = 120;
      room.timers.disconnectTimeLeft = 180;
      room.lastMove = null;
      io.to(socket.roomId).emit("resetBoard");
    }
  });

  socket.on("disconnect", () => {
    const room = rooms[socket.roomId];
    if (!room || !isValidColor(socket.color)) return;

    if (room.players[socket.color]) {
      room.players[socket.color].connected = false;
    }

    if (room.status === "waiting") {
      delete rooms[socket.roomId];
      broadcastLobbyUpdate();
    } else if (room.status === "playing") {
      io.to(socket.roomId).emit(
        "systemMessage",
        "Opponent disconnected. Waiting up to 3 minutes..."
      );
    } else if (room.status === "ended") {
      const p1Connected = Boolean(room.players[1] && room.players[1].connected);
      const p2Connected = Boolean(room.players[2] && room.players[2].connected);
      if (!p1Connected && !p2Connected) {
        delete rooms[socket.roomId];
      }
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Server running on port ${PORT}`));