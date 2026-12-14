const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const { createTypingManager } = require('../utils/typing-manager');
const { emitToAuthenticatedUsers } = require('../utils/socket-emitter');

const TEST_JWT_SECRET = 'typing-test-secret-with-at-least-32-chars!!';
const TEST_GOOGLE_CLIENT_ID = 'typing-test-client.apps.googleusercontent.com';

const createMockSocket = ({
    id,
    sub,
    authExpiresAt = Date.now() + 60_000
}) => {
    const handlers = new Map();
    const emitted = [];
    let connected = true;

    return {
        id,
        connected,
        user: sub ? { sub } : undefined,
        data: {
            ...(sub ? { user: { sub } } : {}),
            authExpiresAt
        },
        emitted,
        on(event, fn) {
            handlers.set(event, fn);
        },
        emit(event, payload) {
            emitted.push({ event, payload });
        },
        disconnect() {
            connected = false;
        },
        async trigger(event, payload) {
            const fn = handlers.get(event);
            if (fn) {
                return fn(payload);
            }
            return undefined;
        }
    };
};

describe('Backend Real-Time Typing Indicator (Transient State, Auth, Multi-Tab, Expiry, and Rate Limiting)', () => {
    let conversations;
    let dbWrites;
    let conversationModel;
    let socketsMap;
    let manager;

    beforeEach(() => {
        dbWrites = [];
        conversations = new Map([
            ['507f1f77bcf86cd799439011', {
                _id: '507f1f77bcf86cd799439011',
                members: ['alice-sub', 'bob-sub']
            }],
            ['507f1f77bcf86cd799439022', {
                _id: '507f1f77bcf86cd799439022',
                members: ['bob-sub', 'charlie-sub']
            }]
        ]);

        conversationModel = {
            async findById(id) {
                return conversations.get(String(id)) || null;
            },
            async findByIdAndUpdate() {
                dbWrites.push('findByIdAndUpdate');
            },
            async create() {
                dbWrites.push('create');
            }
        };

        socketsMap = new Map();
        const ioInstance = { sockets: { sockets: socketsMap } };

        manager = createTypingManager({
            conversationModel,
            emitToUsers: (targets, event, payload) =>
                emitToAuthenticatedUsers(targets, event, payload, { ioInstance }),
            isDatabaseReady: () => true,
            ttlMs: 120,
            minHeartbeatIntervalMs: 30,
            rateLimitWindowMs: 1000,
            rateLimitMaxEvents: 10
        });
    });

    afterEach(() => {
        manager.dispose();
    });

    it('delivers typing:start only to the other conversation participant, ignores sender spoof attempts, and writes nothing to MongoDB', async () => {
        const aliceSock = createMockSocket({ id: 's-a1', sub: 'alice-sub' });
        const bobSock = createMockSocket({ id: 's-b1', sub: 'bob-sub' });
        const charlieSock = createMockSocket({ id: 's-c1', sub: 'charlie-sub' });

        socketsMap.set(aliceSock.id, aliceSock);
        socketsMap.set(bobSock.id, bobSock);
        socketsMap.set(charlieSock.id, charlieSock);

        manager.registerSocketHandlers(aliceSock);

        await aliceSock.trigger('typing:start', {
            conversationId: '507f1f77bcf86cd799439011',
            senderId: 'bob-sub',
            userSub: 'charlie-sub'
        });

        assert.equal(bobSock.emitted.length, 1);
        assert.deepEqual(bobSock.emitted[0], {
            event: 'typing:update',
            payload: {
                conversationId: '507f1f77bcf86cd799439011',
                userSub: 'alice-sub',
                isTyping: true
            }
        });

        // Sender and unrelated users do NOT receive Alice's typing event
        assert.equal(aliceSock.emitted.filter((e) => e.event === 'typing:update').length, 0);
        assert.equal(charlieSock.emitted.length, 0);
        // Zero database writes
        assert.equal(dbWrites.length, 0);
    });

    it('rejects non-participants, invalid payloads, and expired sockets', async () => {
        const aliceSock = createMockSocket({ id: 's-a1', sub: 'alice-sub' });
        const bobSock = createMockSocket({ id: 's-b1', sub: 'bob-sub' });
        const charlieSock = createMockSocket({ id: 's-c1', sub: 'charlie-sub' });
        const expiredAliceSock = createMockSocket({
            id: 's-a-exp',
            sub: 'alice-sub',
            authExpiresAt: Date.now() - 100
        });

        socketsMap.set(aliceSock.id, aliceSock);
        socketsMap.set(bobSock.id, bobSock);
        socketsMap.set(charlieSock.id, charlieSock);
        socketsMap.set(expiredAliceSock.id, expiredAliceSock);

        manager.registerSocketHandlers(charlieSock);
        manager.registerSocketHandlers(expiredAliceSock);

        // Non-participant charlie cannot type in Alice-Bob conversation
        await charlieSock.trigger('typing:start', { conversationId: '507f1f77bcf86cd799439011' });
        assert.equal(bobSock.emitted.length, 0);
        assert.equal(aliceSock.emitted.length, 0);
        assert.equal(charlieSock.emitted[0].event, 'error');

        // Expired socket cannot trigger typing events
        await expiredAliceSock.trigger('typing:start', { conversationId: '507f1f77bcf86cd799439011' });
        assert.equal(bobSock.emitted.length, 0);
    });

    it('refreshes expiry on typing:heartbeat, expires cleanly after inactivity, and clears immediately on typing:stop', async () => {
        const aliceSock = createMockSocket({ id: 's-a1', sub: 'alice-sub' });
        const bobSock = createMockSocket({ id: 's-b1', sub: 'bob-sub' });
        socketsMap.set(aliceSock.id, aliceSock);
        socketsMap.set(bobSock.id, bobSock);

        manager.registerSocketHandlers(aliceSock);

        await aliceSock.trigger('typing:start', { conversationId: '507f1f77bcf86cd799439011' });
        assert.equal(bobSock.emitted.length, 1);

        // Heartbeat at 70ms refreshes 120ms lease past original 120ms deadline
        await new Promise((r) => setTimeout(r, 70));
        await aliceSock.trigger('typing:heartbeat', { conversationId: '507f1f77bcf86cd799439011' });

        await new Promise((r) => setTimeout(r, 70));
        // Still active (only 70ms since heartbeat) -> no stop emitted yet
        assert.equal(bobSock.emitted.filter((e) => e.payload.isTyping === false).length, 0);

        // Wait past remaining 120ms heartbeat lease -> automatic inactivity expiry fires
        await new Promise((r) => setTimeout(r, 90));
        assert.equal(bobSock.emitted.length, 2);
        assert.deepEqual(bobSock.emitted[1], {
            event: 'typing:update',
            payload: {
                conversationId: '507f1f77bcf86cd799439011',
                userSub: 'alice-sub',
                isTyping: false
            }
        });
        assert.deepEqual(manager.getSnapshot(), {});

        // Explicit typing:stop clears immediately
        await aliceSock.trigger('typing:start', { conversationId: '507f1f77bcf86cd799439011' });
        assert.equal(bobSock.emitted.length, 3);
        await aliceSock.trigger('typing:stop', { conversationId: '507f1f77bcf86cd799439011' });
        assert.equal(bobSock.emitted.length, 4);
        assert.equal(bobSock.emitted[3].payload.isTyping, false);
        assert.deepEqual(manager.getSnapshot(), {});
    });

    it('keeps user typing across multiple sockets until all tabs stop or disconnect', async () => {
        const aliceTab1 = createMockSocket({ id: 's-a1', sub: 'alice-sub' });
        const aliceTab2 = createMockSocket({ id: 's-a2', sub: 'alice-sub' });
        const bobSock = createMockSocket({ id: 's-b1', sub: 'bob-sub' });

        socketsMap.set(aliceTab1.id, aliceTab1);
        socketsMap.set(aliceTab2.id, aliceTab2);
        socketsMap.set(bobSock.id, bobSock);

        manager.registerSocketHandlers(aliceTab1);
        manager.registerSocketHandlers(aliceTab2);

        await aliceTab1.trigger('typing:start', { conversationId: '507f1f77bcf86cd799439011' });
        await aliceTab2.trigger('typing:start', { conversationId: '507f1f77bcf86cd799439011' });

        // Starting on tab 2 does NOT emit duplicate isTyping: true
        assert.equal(bobSock.emitted.length, 1);

        // Stopping tab 1 leaves tab 2 active -> Bob must NOT receive isTyping: false
        await aliceTab1.trigger('typing:stop', { conversationId: '507f1f77bcf86cd799439011' });
        assert.equal(bobSock.emitted.length, 1);
        assert.deepEqual(manager.getSnapshot()['507f1f77bcf86cd799439011']['alice-sub'].sockets, ['s-a2']);

        // Disconnecting tab 2 immediately clears typing state and notifies Bob
        manager.handleSocketDisconnect(aliceTab2);
        assert.equal(bobSock.emitted.length, 2);
        assert.deepEqual(bobSock.emitted[1].payload, {
            conversationId: '507f1f77bcf86cd799439011',
            userSub: 'alice-sub',
            isTyping: false
        });
        assert.deepEqual(manager.getSnapshot(), {});
    });

    it('throttles excessive typing bursts per socket while keeping stop operational', async () => {
        const aliceSock = createMockSocket({ id: 's-a1', sub: 'alice-sub' });
        const bobSock = createMockSocket({ id: 's-b1', sub: 'bob-sub' });
        socketsMap.set(aliceSock.id, aliceSock);
        socketsMap.set(bobSock.id, bobSock);

        manager.registerSocketHandlers(aliceSock);

        let acceptedCount = 0;
        for (let i = 0; i < 15; i += 1) {
            const ok = await manager.handleTypingActive(
                aliceSock,
                { conversationId: '507f1f77bcf86cd799439011' },
                'typing:start'
            );
            if (ok) acceptedCount += 1;
        }
        assert.equal(acceptedCount, 10);

        const stopped = await manager.handleTypingStop(
            aliceSock,
            { conversationId: '507f1f77bcf86cd799439011' }
        );
        assert.equal(stopped, true);
        assert.equal(bobSock.emitted.at(-1).payload.isTyping, false);
    });

    it('rejects typing events from expired JWT sockets on the real Socket.IO server', async () => {
        const origEnv = { ...process.env };
        process.env.NODE_ENV = 'development';
        process.env.JWT_SECRET = TEST_JWT_SECRET;
        process.env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
        process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
        process.env.SERVER_URL = 'http://localhost:8000';

        const uploadModulePath = require.resolve('../middleware/upload');
        require.cache[uploadModulePath] = {
            id: uploadModulePath,
            filename: uploadModulePath,
            loaded: true,
            exports: { single: () => (_req, _res, next) => next() }
        };

        const { io, server, applySecurityConfig } = require('../index');
        applySecurityConfig();

        const port = await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
        const token = jwt.sign({}, TEST_JWT_SECRET, {
            algorithm: 'HS256',
            expiresIn: '5s',
            issuer: 'whatsapp-clone-api',
            audience: 'whatsapp-clone-client',
            subject: 'typing-expiring-user'
        });

        try {
            const openRes = await new Promise((resolve, reject) => {
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: '/socket.io/?EIO=4&transport=polling',
                    headers: { Origin: 'http://localhost:3000' }
                }, (res) => {
                    let data = '';
                    res.on('data', (c) => { data += c; });
                    res.on('end', () => resolve(data));
                });
                req.on('error', reject);
                req.end();
            });
            const sid = JSON.parse(openRes.slice(openRes.indexOf('{'))).sid;

            await new Promise((resolve, reject) => {
                const body = `40${JSON.stringify({ token })}`;
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
                    method: 'POST',
                    headers: {
                        Origin: 'http://localhost:3000',
                        'Content-Type': 'text/plain',
                        'Content-Length': Buffer.byteLength(body)
                    }
                }, (res) => {
                    res.resume();
                    res.on('end', resolve);
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });

            let targetSocket = null;
            for (let i = 0; i < 20; i += 1) {
                targetSocket = [...io.sockets.sockets.values()].find((s) => s.user?.sub === 'typing-expiring-user') || null;
                if (targetSocket) break;
                await new Promise((r) => setTimeout(r, 25));
            }
            assert.ok(targetSocket);

            // Force socket expiration and emit typing:start -> server socket.use must disconnect instead of processing
            targetSocket.data.authExpiresAt = Date.now() - 500;
            const disconnectPromise = new Promise((resolve) => targetSocket.once('disconnect', resolve));

            await new Promise((resolve, reject) => {
                const body = `42${JSON.stringify(['typing:start', { conversationId: '507f1f77bcf86cd799439011' }])}`;
                const req = http.request({
                    hostname: '127.0.0.1',
                    port,
                    path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
                    method: 'POST',
                    headers: {
                        Origin: 'http://localhost:3000',
                        'Content-Type': 'text/plain',
                        'Content-Length': Buffer.byteLength(body)
                    }
                }, (res) => {
                    res.resume();
                    res.on('end', resolve);
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });

            await disconnectPromise;
            assert.equal(targetSocket.connected, false);
        } finally {
            await new Promise((resolve) => server.close(resolve));
            Object.assign(process.env, origEnv);
        }
    });
});
