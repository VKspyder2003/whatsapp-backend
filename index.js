const express = require('express');
const dotenv = require('dotenv');
const cors = require('cors');
const bodyParser = require('body-parser');
const http = require('http');
const { Server } = require('socket.io');

dotenv.config();

const Route = require('./routes/route');
const { Connection } = require('./database/db');
const { createRequireSocketAuth } = require('./middleware/auth');
const {
    getAllowedOrigins,
    parseTrustProxy,
    validateAuthConfig,
    requireHttpsInProduction,
    createRequireEngineWssInProduction,
    createRequireWssInProduction
} = require('./config/auth');

const app = express();
let validatedAllowedOrigins = null;

const applySecurityConfig = () => {
    const config = validateAuthConfig();
    app.set('trust proxy', config.trustProxy);
    validatedAllowedOrigins = config.allowedOrigins;
    return config;
};

app.set('trust proxy', parseTrustProxy());

const corsOriginCheck = (origin, callback) => {
    if (!origin) {
        return callback(null, false);
    }

    try {
        const allowedOrigins = validatedAllowedOrigins || getAllowedOrigins();
        return callback(null, allowedOrigins.includes(origin));
    } catch (error) {
        return callback(error);
    }
};

app.use(requireHttpsInProduction);
app.use(cors({
  origin: corsOriginCheck,
  credentials: true,
  methods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization'],
  exposedHeaders: ['Content-Disposition', 'Content-Type', 'Content-Length']
}));
app.use(bodyParser.json({ extended: true }));
app.use(bodyParser.urlencoded({ extended: true }));
app.use('/', Route);

const server = http.createServer(app);

const io = new Server(server, {
    cors: {
        origin: corsOriginCheck,
        methods: ['GET', 'POST'],
        credentials: true
    },
});

io.engine.use(createRequireEngineWssInProduction(app));
io.use(createRequireWssInProduction(app));
io.use(createRequireSocketAuth());

let users = [];
const incognitoConversations = new Map();

const getSocketAuthenticatedSub = (socket) => {
    const rawSub = socket?.user?.sub || socket?.data?.user?.sub;
    return typeof rawSub === 'string' ? rawSub.trim() : '';
};

const buildSafeSocketUser = (authenticatedSub, userData, socketId) => {
    const base = userData && typeof userData === 'object' && !Array.isArray(userData)
        ? { ...userData }
        : {};
    delete base.token;
    delete base.credential;
    return {
        ...base,
        sub: authenticatedSub,
        socketId
    };
};

const addUser = (authenticatedSub, userData, socketId) => {
    users = users.filter((user) => user.sub !== authenticatedSub);
    users.push(buildSafeSocketUser(authenticatedSub, userData, socketId));
};

const removeUser = (socketId) => {
    users = users.filter(user => user.socketId !== socketId);
}

const getUser = (userId) => {
    return users.find(user => user.sub === userId);
}

const getConversationKey = (senderId, receiverId) => {
    return [senderId, receiverId].sort().join(':');
}

const emitToParticipants = (participantIds, event, payload) => {
    participantIds.forEach((participantId) => {
        const user = getUser(participantId);

        if (user?.socketId) {
            io.to(user.socketId).emit(event, payload);
        }
    });
}

io.on('connection', (socket) => {
    const authenticatedSub = getSocketAuthenticatedSub(socket);
    if (!authenticatedSub) {
        socket.disconnect(true);
        return;
    }

    console.log('user connected');

    // Connect
    socket.on('addUser', (userData) => {
        if (userData !== undefined && userData !== null) {
            if (typeof userData !== 'object' || Array.isArray(userData)) {
                socket.emit('error', { message: 'Invalid user payload.' });
                return;
            }
            if (
                userData.sub !== undefined &&
                userData.sub !== null &&
                (typeof userData.sub !== 'string' || userData.sub.trim() !== authenticatedSub)
            ) {
                socket.emit('error', { message: 'Socket identity mismatch.' });
                return;
            }
        }

        addUser(authenticatedSub, userData, socket.id);
        io.emit('getUsers', users);
    });

    // Send message
    socket.on('sendMessage', (data) => {
        if (!data || typeof data !== 'object' || !data.receiverId) return;

        if (
            data.senderId !== undefined &&
            data.senderId !== null &&
            String(data.senderId).trim() !== authenticatedSub
        ) {
            socket.emit('error', { message: 'Sender identity mismatch.' });
            return;
        }

        const user = getUser(data.receiverId);
        if (user) {
            io.to(user.socketId).emit('getMessage', {
                ...data,
                senderId: authenticatedSub
            });
        }
    });

    socket.on('getIncognitoState', ({ senderId, receiverId } = {}) => {
        if (!receiverId) return;
        if (senderId !== undefined && senderId !== null && String(senderId).trim() !== authenticatedSub) {
            socket.emit('error', { message: 'Socket identity mismatch.' });
            return;
        }

        const participants = [authenticatedSub, receiverId];
        const key = getConversationKey(authenticatedSub, receiverId);

        socket.emit('incognitoUpdated', {
            participants,
            isIncognito: Boolean(incognitoConversations.get(key))
        });
    });

    // Toggle incognito mode for both participants.
    socket.on('setIncognito', ({ senderId, receiverId, isIncognito } = {}) => {
        if (!receiverId) return;
        if (senderId !== undefined && senderId !== null && String(senderId).trim() !== authenticatedSub) {
            socket.emit('error', { message: 'Socket identity mismatch.' });
            return;
        }

        const participants = [authenticatedSub, receiverId];
        const key = getConversationKey(authenticatedSub, receiverId);
        const nextIncognitoState = Boolean(isIncognito);

        if (nextIncognitoState) {
            incognitoConversations.set(key, true);
        } else {
            incognitoConversations.delete(key);
        }

        emitToParticipants(participants, 'incognitoUpdated', {
            participants,
            isIncognito: nextIncognitoState,
            changedBy: authenticatedSub
        });
    });

    // Disconnect
    socket.on('disconnect', () => {
        console.log('user disconnected');
        removeUser(socket.id);
        io.emit('getUsers', users);
    });
});

const PORT = process.env.PORT || 8000;

const startServer = async () => {
    applySecurityConfig();
    await Connection();

    return new Promise((resolve) => {
        server.listen(PORT, () => {
            console.log(`HTTP and WebSocket servers are running on port ${PORT}`);
            resolve(server);
        });
    });
};

if (require.main === module) {
    startServer().catch((error) => {
        console.error('Failed to start server:', error.message);
        process.exit(1);
    });
}

module.exports = { app, server, io, startServer, applySecurityConfig };
