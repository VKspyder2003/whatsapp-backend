const express = require('express');
const dotenv = require('dotenv');
const cors = require('cors');
const bodyParser = require('body-parser');
const http = require('http');
const mongoose = require('mongoose');
const { Server } = require('socket.io');

dotenv.config();

const Route = require('./routes/route');
const User = require('./modal/User');
const { Connection } = require('./database/db');
const { createAuthError, createRequireSocketAuth } = require('./middleware/auth');
const {
    emitToAuthenticatedUsers,
    isSocketExpired,
    registerSocketServer
} = require('./utils/socket-emitter');
const { createTypingManager } = require('./utils/typing-manager');
const { createRequestLoggerMiddleware, logUserActivity } = require('./utils/logger');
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
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With'],
  exposedHeaders: ['Content-Disposition', 'Content-Type', 'Content-Length']
}));
app.use(bodyParser.json({ extended: true }));
app.use(bodyParser.urlencoded({ extended: true }));
app.use(createRequestLoggerMiddleware());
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
registerSocketServer(io);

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

const typingManager = createTypingManager({
    emitToUsers: (targets, event, payload) => emitToAuthenticatedUsers(targets, event, payload, { ioInstance: io })
});

const emitToParticipants = (participantIds, event, payload) => {
    emitToAuthenticatedUsers(participantIds, event, payload, { ioInstance: io });
}

const lookupSocketUserEmail = async (sub) => {
    if (!sub || mongoose.connection.readyState !== 1) {
        return null;
    }
    try {
        const userDoc = await User.findOne({ sub }).select('email').lean();
        return userDoc?.email || null;
    } catch (_error) {
        return null;
    }
};

io.on('connection', (socket) => {
    const authenticatedSub = getSocketAuthenticatedSub(socket);
    if (!authenticatedSub || isSocketExpired(socket)) {
        socket.disconnect(true);
        return;
    }

    let socketUserEmail = null;
    logUserActivity('socket.connected', {
        userSub: authenticatedSub,
        socketId: socket.id
    });
    lookupSocketUserEmail(authenticatedSub).then((resolvedEmail) => {
        if (resolvedEmail) {
            socketUserEmail = resolvedEmail;
            logUserActivity('socket.user_identified', {
                userSub: authenticatedSub,
                email: resolvedEmail,
                socketId: socket.id
            });
        }
    });

    const disconnectIfExpired = () => {
        if (!isSocketExpired(socket)) {
            return false;
        }
        logUserActivity('socket.auth_expired', {
            userSub: authenticatedSub,
            email: socketUserEmail,
            socketId: socket.id
        }, 'warn');
        typingManager.handleSocketDisconnect(socket);
        removeUser(socket.id);
        io.emit('getUsers', users);
        socket.emit('authExpired', {
            code: 'AUTH_EXPIRED',
            message: 'Authentication token has expired.'
        });
        socket.disconnect(true);
        return true;
    };

    let expiryTimer = null;
    if (typeof socket.data?.authExpiresAt === 'number') {
        const remainingMs = Math.max(0, socket.data.authExpiresAt - Date.now());
        // Timer only fires up to ~24.8d cleanly in Node; 30m fits easily inside setTimeout range.
        expiryTimer = setTimeout(() => {
            disconnectIfExpired();
        }, Math.min(remainingMs, 2147483647));
        expiryTimer.unref?.();
    }

    // Re-check JWT expiry before handling any incoming socket event so expired sockets cannot process events.
    socket.use((_packet, next) => {
        if (disconnectIfExpired()) {
            return next(createAuthError('Authentication token has expired.', {
                statusCode: 401,
                code: 'AUTH_EXPIRED'
            }));
        }
        return next();
    });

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
                logUserActivity('socket.identity_mismatch', {
                    actorSub: authenticatedSub,
                    event: 'addUser',
                    socketId: socket.id
                }, 'warn');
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
            logUserActivity('socket.identity_mismatch', {
                actorSub: authenticatedSub,
                event: 'sendMessage',
                socketId: socket.id
            }, 'warn');
            socket.emit('error', { message: 'Sender identity mismatch.' });
            return;
        }

        emitToAuthenticatedUsers(
            [data.receiverId],
            'getMessage',
            {
                ...data,
                senderId: authenticatedSub
            },
            { ioInstance: io }
        );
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
        logUserActivity('socket.incognito_toggled', {
            actorSub: authenticatedSub,
            email: socketUserEmail,
            partnerSub: receiverId,
            isIncognito: nextIncognitoState
        });
    });

    typingManager.registerSocketHandlers(socket);

    // Disconnect
    socket.on('disconnect', (reason) => {
        if (expiryTimer) {
            clearTimeout(expiryTimer);
            expiryTimer = null;
        }
        typingManager.handleSocketDisconnect(socket);
        logUserActivity('socket.disconnected', {
            userSub: authenticatedSub,
            email: socketUserEmail,
            socketId: socket.id,
            reason: reason || 'unknown'
        });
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
