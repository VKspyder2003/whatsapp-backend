const mongoose = require('mongoose');
const Conversation = require('../modal/Conversation');
const { isSocketExpired, emitToAuthenticatedUsers } = require('./socket-emitter');

const DEFAULT_TYPING_TTL_MS = 5000;
const DEFAULT_MIN_HEARTBEAT_INTERVAL_MS = 1000;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 10000;
const DEFAULT_RATE_LIMIT_MAX_EVENTS = 40;

const createTypingManager = ({
    conversationModel = Conversation,
    emitToUsers = emitToAuthenticatedUsers,
    isDatabaseReady = () => mongoose.connection.readyState === 1,
    ttlMs = DEFAULT_TYPING_TTL_MS,
    minHeartbeatIntervalMs = DEFAULT_MIN_HEARTBEAT_INTERVAL_MS,
    rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
    rateLimitMaxEvents = DEFAULT_RATE_LIMIT_MAX_EVENTS
} = {}) => {
    // Map<conversationId, Map<userSub, { sockets: Map<socketId, number>, recipients: Set<string>, timeoutId: Timeout|null }>>
    const activeTyping = new Map();
    // Reverse index for O(1) disconnect cleanup: Map<socketId, Set<conversationId>>
    const socketConversations = new Map();
    // Per-socket sliding-window rate limiter & heartbeat throttle
    const socketRateBuckets = new Map();
    const lastHeartbeatBySocketConv = new Map();

    const clearEntryTimer = (entry) => {
        if (entry?.timeoutId) {
            clearTimeout(entry.timeoutId);
            entry.timeoutId = null;
        }
    };

    const getAuthenticatedSub = (socket) => {
        const rawSub = socket?.user?.sub || socket?.data?.user?.sub;
        return typeof rawSub === 'string' ? rawSub.trim() : '';
    };

    const isSocketEventAllowed = (socketId, eventName, conversationId, nowMs = Date.now()) => {
        // Always permit explicit typing:stop so disconnecting/clearing/switching stays accurate.
        if (eventName === 'typing:stop') {
            return true;
        }

        let bucket = socketRateBuckets.get(socketId);
        if (!bucket) {
            bucket = { windowStartMs: nowMs, count: 0 };
            socketRateBuckets.set(socketId, bucket);
        }

        if (nowMs - bucket.windowStartMs >= rateLimitWindowMs) {
            bucket.windowStartMs = nowMs;
            bucket.count = 0;
        }

        if (bucket.count >= rateLimitMaxEvents) {
            return false;
        }

        if (eventName === 'typing:heartbeat') {
            const throttleKey = `${socketId}:${conversationId}`;
            const lastMs = lastHeartbeatBySocketConv.get(throttleKey) || 0;
            if (nowMs - lastMs < minHeartbeatIntervalMs) {
                return false;
            }
            lastHeartbeatBySocketConv.set(throttleKey, nowMs);
        }

        bucket.count += 1;
        return true;
    };

    const pruneExpiredSockets = (entry, nowMs = Date.now()) => {
        for (const [sockId, exp] of entry.sockets.entries()) {
            if (exp <= nowMs) {
                entry.sockets.delete(sockId);
                const convSet = socketConversations.get(sockId);
                if (convSet) {
                    convSet.delete(entry.conversationId);
                    if (convSet.size === 0) {
                        socketConversations.delete(sockId);
                    }
                }
            }
        }
    };

    const removeEntryIfEmpty = (conversationId, userSub, convMap, entry, { emitStop = false } = {}) => {
        if (entry.sockets.size > 0) {
            return false;
        }

        clearEntryTimer(entry);
        convMap.delete(userSub);
        if (convMap.size === 0) {
            activeTyping.delete(conversationId);
        }

        if (emitStop && entry.recipients.size > 0) {
            emitToUsers([...entry.recipients], 'typing:update', {
                conversationId,
                userSub,
                isTyping: false
            });
        }
        return true;
    };

    const scheduleExpiryTimer = (conversationId, userSub, convMap, entry) => {
        clearEntryTimer(entry);
        if (entry.sockets.size === 0) {
            return;
        }

        let maxExpiresAt = 0;
        for (const exp of entry.sockets.values()) {
            if (exp > maxExpiresAt) {
                maxExpiresAt = exp;
            }
        }

        const delayMs = Math.max(1, maxExpiresAt - Date.now());
        entry.timeoutId = setTimeout(() => {
            entry.timeoutId = null;
            const currentConvMap = activeTyping.get(conversationId);
            const currentEntry = currentConvMap?.get(userSub);
            if (!currentEntry || currentEntry !== entry) {
                return;
            }

            const nowMs = Date.now();
            pruneExpiredSockets(currentEntry, nowMs);
            if (currentEntry.sockets.size === 0) {
                removeEntryIfEmpty(conversationId, userSub, currentConvMap, currentEntry, { emitStop: true });
            } else {
                scheduleExpiryTimer(conversationId, userSub, currentConvMap, currentEntry);
            }
        }, delayMs);
        entry.timeoutId.unref?.();
    };

    const validateAndLoadConversation = async (socket, payload) => {
        const authenticatedSub = getAuthenticatedSub(socket);
        if (!authenticatedSub || isSocketExpired(socket)) {
            return { ok: false, reason: 'unauthorized' };
        }

        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            socket.emit('error', { message: 'Invalid typing payload.' });
            return { ok: false, reason: 'invalid_payload' };
        }

        const conversationId = typeof payload.conversationId === 'string'
            ? payload.conversationId.trim()
            : '';
        if (!conversationId) {
            socket.emit('error', { message: 'Conversation id is required.' });
            return { ok: false, reason: 'invalid_conversation' };
        }

        if (conversationModel === Conversation && !mongoose.Types.ObjectId.isValid(conversationId)) {
            socket.emit('error', { message: 'Invalid conversation id.' });
            return { ok: false, reason: 'invalid_conversation' };
        }

        if (conversationModel === Conversation && !isDatabaseReady()) {
            return { ok: false, reason: 'db_unavailable' };
        }

        const conversation = await conversationModel.findById(conversationId);
        if (!conversation || !Array.isArray(conversation.members) || !conversation.members.includes(authenticatedSub)) {
            socket.emit('error', { message: 'Not authorized for this conversation.' });
            return { ok: false, reason: 'forbidden' };
        }

        const recipients = [...new Set(
            conversation.members
                .filter((member) => typeof member === 'string' && member.trim() !== '' && member.trim() !== authenticatedSub)
                .map((member) => member.trim())
        )];

        return { ok: true, authenticatedSub, conversationId, recipients };
    };

    const handleTypingActive = async (socket, payload, eventName) => {
        const check = await validateAndLoadConversation(socket, payload);
        if (!check.ok) {
            return false;
        }

        const { authenticatedSub, conversationId, recipients } = check;
        const nowMs = Date.now();
        if (!isSocketEventAllowed(socket.id, eventName, conversationId, nowMs)) {
            return false;
        }

        let convMap = activeTyping.get(conversationId);
        if (!convMap) {
            convMap = new Map();
            activeTyping.set(conversationId, convMap);
        }

        let entry = convMap.get(authenticatedSub);
        if (!entry) {
            entry = {
                conversationId,
                sockets: new Map(),
                recipients: new Set(recipients),
                timeoutId: null
            };
            convMap.set(authenticatedSub, entry);
        } else {
            pruneExpiredSockets(entry, nowMs);
            entry.recipients = new Set(recipients);
        }

        const wasActive = entry.sockets.size > 0;
        entry.sockets.set(socket.id, nowMs + ttlMs);

        let sockConvs = socketConversations.get(socket.id);
        if (!sockConvs) {
            sockConvs = new Set();
            socketConversations.set(socket.id, sockConvs);
        }
        sockConvs.add(conversationId);

        scheduleExpiryTimer(conversationId, authenticatedSub, convMap, entry);

        if (!wasActive && recipients.length > 0) {
            emitToUsers(recipients, 'typing:update', {
                conversationId,
                userSub: authenticatedSub,
                isTyping: true
            });
        }

        return true;
    };

    const handleTypingStop = async (socket, payload) => {
        const check = await validateAndLoadConversation(socket, payload);
        if (!check.ok) {
            return false;
        }

        const { authenticatedSub, conversationId, recipients } = check;
        const convMap = activeTyping.get(conversationId);
        const entry = convMap?.get(authenticatedSub);

        lastHeartbeatBySocketConv.delete(`${socket.id}:${conversationId}`);
        const sockConvs = socketConversations.get(socket.id);
        if (sockConvs) {
            sockConvs.delete(conversationId);
            if (sockConvs.size === 0) {
                socketConversations.delete(socket.id);
            }
        }

        if (!entry) {
            return true;
        }

        const nowMs = Date.now();
        pruneExpiredSockets(entry, nowMs);
        entry.recipients = new Set(recipients);
        entry.sockets.delete(socket.id);

        if (entry.sockets.size === 0) {
            removeEntryIfEmpty(conversationId, authenticatedSub, convMap, entry, { emitStop: true });
        } else {
            scheduleExpiryTimer(conversationId, authenticatedSub, convMap, entry);
        }

        return true;
    };

    const handleSocketDisconnect = (socket) => {
        if (!socket?.id) {
            return;
        }

        const authenticatedSub = getAuthenticatedSub(socket);
        socketRateBuckets.delete(socket.id);

        for (const key of lastHeartbeatBySocketConv.keys()) {
            if (key.startsWith(`${socket.id}:`)) {
                lastHeartbeatBySocketConv.delete(key);
            }
        }

        const convIds = socketConversations.get(socket.id);
        socketConversations.delete(socket.id);
        if (!convIds || convIds.size === 0 || !authenticatedSub) {
            return;
        }

        const nowMs = Date.now();
        for (const conversationId of convIds) {
            const convMap = activeTyping.get(conversationId);
            const entry = convMap?.get(authenticatedSub);
            if (!entry) {
                continue;
            }

            pruneExpiredSockets(entry, nowMs);
            entry.sockets.delete(socket.id);

            if (entry.sockets.size === 0) {
                removeEntryIfEmpty(conversationId, authenticatedSub, convMap, entry, { emitStop: true });
            } else {
                scheduleExpiryTimer(conversationId, authenticatedSub, convMap, entry);
            }
        }
    };

    const registerSocketHandlers = (socket) => {
        socket.on('typing:start', (payload) => handleTypingActive(socket, payload, 'typing:start'));
        socket.on('typing:heartbeat', (payload) => handleTypingActive(socket, payload, 'typing:heartbeat'));
        socket.on('typing:stop', (payload) => handleTypingStop(socket, payload));
    };

    const dispose = () => {
        for (const convMap of activeTyping.values()) {
            for (const entry of convMap.values()) {
                clearEntryTimer(entry);
            }
        }
        activeTyping.clear();
        socketConversations.clear();
        socketRateBuckets.clear();
        lastHeartbeatBySocketConv.clear();
    };

    const getSnapshot = () => {
        const result = {};
        const nowMs = Date.now();
        for (const [conversationId, convMap] of activeTyping.entries()) {
            const users = {};
            for (const [userSub, entry] of convMap.entries()) {
                const activeSockets = [];
                for (const [sockId, exp] of entry.sockets.entries()) {
                    if (exp > nowMs) {
                        activeSockets.push(sockId);
                    }
                }
                if (activeSockets.length > 0) {
                    users[userSub] = { sockets: activeSockets };
                }
            }
            if (Object.keys(users).length > 0) {
                result[conversationId] = users;
            }
        }
        return result;
    };

    return {
        handleTypingActive,
        handleTypingStop,
        handleSocketDisconnect,
        registerSocketHandlers,
        dispose,
        getSnapshot
    };
};

module.exports = {
    DEFAULT_TYPING_TTL_MS,
    DEFAULT_MIN_HEARTBEAT_INTERVAL_MS,
    DEFAULT_RATE_LIMIT_WINDOW_MS,
    DEFAULT_RATE_LIMIT_MAX_EVENTS,
    createTypingManager
};
