let registeredIo = null;

const isSocketExpired = (socket, nowMs = Date.now()) => {
    const expiresAt = socket?.data?.authExpiresAt;
    return typeof expiresAt === 'number' && nowMs >= expiresAt;
};

const registerSocketServer = (ioInstance) => {
    registeredIo = ioInstance || null;
};

const getRegisteredSocketServer = () => registeredIo;

const emitToAuthenticatedUsers = (targetSubs, event, payload, { ioInstance = registeredIo } = {}) => {
    if (!ioInstance || !Array.isArray(targetSubs) || targetSubs.length === 0) {
        return 0;
    }

    const targets = new Set(
        targetSubs
            .filter((sub) => typeof sub === 'string' && sub.trim() !== '')
            .map((sub) => sub.trim())
    );
    if (targets.size === 0) {
        return 0;
    }

    const socketsMap = ioInstance.sockets?.sockets;
    if (!socketsMap || typeof socketsMap.values !== 'function') {
        return 0;
    }

    let deliveredCount = 0;
    const nowMs = Date.now();

    for (const socket of socketsMap.values()) {
        const socketSub = socket?.user?.sub || socket?.data?.user?.sub;
        if (!socketSub || !targets.has(socketSub)) {
            continue;
        }

        if (isSocketExpired(socket, nowMs)) {
            socket.emit('authExpired', {
                code: 'AUTH_EXPIRED',
                message: 'Authentication token has expired.'
            });
            socket.disconnect(true);
            continue;
        }

        socket.emit(event, payload);
        deliveredCount += 1;
    }

    return deliveredCount;
};

module.exports = {
    isSocketExpired,
    registerSocketServer,
    getRegisteredSocketServer,
    emitToAuthenticatedUsers
};
