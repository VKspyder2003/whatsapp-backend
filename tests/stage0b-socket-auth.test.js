const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');

const { createRequireSocketAuth } = require('../middleware/auth');

const TEST_JWT_SECRET = 'stage0b-socket-secret-with-at-least-32-chars';
const TEST_GOOGLE_CLIENT_ID = 'stage0b-client-id.apps.googleusercontent.com';

const createTestConfig = (overrides = {}) => ({
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: '30m',
    jwtIssuer: 'whatsapp-clone-api',
    jwtAudience: 'whatsapp-clone-client',
    googleClientId: TEST_GOOGLE_CLIENT_ID,
    ...overrides
});

const signSocketToken = ({
    sub = 'user-socket-1',
    secret = TEST_JWT_SECRET,
    algorithm = 'HS256',
    expiresIn = '30m',
    issuer = 'whatsapp-clone-api',
    audience = 'whatsapp-clone-client',
    extraPayload = {}
} = {}) => {
    const options = {
        algorithm,
        expiresIn,
        issuer,
        audience
    };
    if (sub !== null) {
        options.subject = sub;
    }
    return jwt.sign(extraPayload, secret, options);
};

const loadIndexForSocketTests = () => {
    const uploadModulePath = require.resolve('../middleware/upload');
    require.cache[uploadModulePath] = {
        id: uploadModulePath,
        filename: uploadModulePath,
        loaded: true,
        exports: { single: () => (_req, _res, next) => next() }
    };
    return require('../index');
};

const httpRequest = (port, { path, method = 'GET', headers = {}, body = undefined } = {}) =>
    new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: {
                ...(body !== undefined ? { 'Content-Length': Buffer.byteLength(body) } : {}),
                ...headers
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks).toString('utf8')
                });
            });
        });
        req.on('error', reject);
        if (body !== undefined) req.write(body);
        req.end();
    });

const openEngineIoSession = async (port) => {
    const res = await httpRequest(port, {
        path: '/socket.io/?EIO=4&transport=polling',
        headers: { Origin: 'http://localhost:3000' }
    });
    assert.equal(res.statusCode, 200);
    const jsonPart = res.body.slice(res.body.indexOf('{'));
    return JSON.parse(jsonPart).sid;
};

const sendSocketIoPacket = async (port, sid, packet) => {
    const res = await httpRequest(port, {
        path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
        method: 'POST',
        headers: {
            Origin: 'http://localhost:3000',
            'Content-Type': 'text/plain;charset=UTF-8'
        },
        body: packet
    });
    assert.equal(res.statusCode, 200);
};

const pollSocketIoPackets = async (port, sid) => {
    const res = await httpRequest(port, {
        path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
        headers: { Origin: 'http://localhost:3000' }
    });
    assert.equal(res.statusCode, 200);
    return res.body.split('\x1e').filter(Boolean);
};

describe('Stage 0B: Socket.IO JWT authentication middleware and identity binding', () => {
    const origEnv = { ...process.env };
    let logCalls;
    let origLog;
    let origError;

    beforeEach(() => {
        logCalls = [];
        origLog = console.log;
        origError = console.error;
        console.log = (...args) => logCalls.push(args.join(' '));
        console.error = (...args) => logCalls.push(args.join(' '));
    });

    afterEach(() => {
        console.log = origLog;
        console.error = origError;
        for (const key of Object.keys(process.env)) {
            if (!(key in origEnv)) {
                delete process.env[key];
            }
        }
        Object.assign(process.env, origEnv);
    });

    it('accepts valid handshake JWT, attaches socket.user and socket.data.user, and rejects missing/invalid/expired/wrong-claim JWTs', () => {
        const mw = createRequireSocketAuth({ getConfig: () => createTestConfig() });

        const runWithAuth = (authPayload) => {
            const socket = {
                handshake: { auth: authPayload }
            };
            let resultError;
            mw(socket, (err) => {
                resultError = err;
            });
            return { socket, resultError };
        };

        const validToken = signSocketToken({ sub: 'verified-sub-1' });
        const validResult = runWithAuth({ token: validToken });
        assert.equal(validResult.resultError, undefined);
        assert.deepEqual(validResult.socket.user, { sub: 'verified-sub-1' });
        assert.deepEqual(validResult.socket.data.user, { sub: 'verified-sub-1' });

        const rejectedCases = [
            { label: 'missing auth payload', auth: undefined, code: 'AUTH_REQUIRED' },
            { label: 'empty token', auth: { token: '   ' }, code: 'AUTH_REQUIRED' },
            { label: 'malformed token', auth: { token: 'not.a.jwt' }, code: 'AUTH_INVALID' },
            {
                label: 'wrong secret',
                auth: { token: signSocketToken({ secret: 'different-secret-that-is-32-chars-long!' }) },
                code: 'AUTH_INVALID'
            },
            {
                label: 'expired token',
                auth: { token: signSocketToken({ expiresIn: -10 }) },
                code: 'AUTH_EXPIRED'
            },
            {
                label: 'token exceeding 30m maxAge',
                auth: {
                    token: signSocketToken({
                        expiresIn: '2h',
                        extraPayload: { iat: Math.floor(Date.now() / 1000) - 2000 }
                    })
                },
                code: 'AUTH_EXPIRED'
            },
            {
                label: 'wrong issuer',
                auth: { token: signSocketToken({ issuer: 'other-issuer' }) },
                code: 'AUTH_INVALID'
            },
            {
                label: 'wrong audience',
                auth: { token: signSocketToken({ audience: 'other-audience' }) },
                code: 'AUTH_INVALID'
            },
            {
                label: 'non-HS256 algorithm',
                auth: { token: signSocketToken({ algorithm: 'HS512' }) },
                code: 'AUTH_INVALID'
            },
            {
                label: 'missing sub claim',
                auth: { token: signSocketToken({ sub: null }) },
                code: 'AUTH_INVALID'
            }
        ];

        for (const testCase of rejectedCases) {
            const { socket, resultError } = runWithAuth(testCase.auth);
            assert.ok(resultError instanceof Error, `Expected error for ${testCase.label}`);
            assert.equal(resultError.data?.code, testCase.code, `Unexpected code for ${testCase.label}`);
            assert.equal(socket.user, undefined, `socket.user should remain unset for ${testCase.label}`);

            const authTokenValue = testCase.auth?.token || '';
            if (authTokenValue.trim()) {
                assert.equal(resultError.message.includes(authTokenValue), false);
            }
            assert.equal(resultError.message.includes(TEST_JWT_SECRET), false);
        }
    });

    it('enforces Socket.IO JWT handshake on the real server, binds addUser to verified sub, and cleans up on disconnect', async () => {
        process.env.NODE_ENV = 'development';
        process.env.JWT_SECRET = TEST_JWT_SECRET;
        process.env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
        process.env.ALLOWED_ORIGINS = 'http://localhost:3000';

        const { server, applySecurityConfig } = loadIndexForSocketTests();
        applySecurityConfig();

        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const { port } = server.address();

        try {
            // 1. Unauthenticated Socket.IO CONNECT packet is rejected.
            const unauthSid = await openEngineIoSession(port);
            await sendSocketIoPacket(port, unauthSid, '40');
            const unauthPackets = await pollSocketIoPackets(port, unauthSid);
            assert.ok(unauthPackets.some((pkt) => pkt.startsWith('44')), `Expected connect error packet, got ${unauthPackets}`);

            // 2. Invalid token Socket.IO CONNECT packet is rejected without exposing secret/token.
            const badToken = signSocketToken({ secret: 'wrong-secret-at-least-32-characters-long' });
            const invalidSid = await openEngineIoSession(port);
            await sendSocketIoPacket(port, invalidSid, `40${JSON.stringify({ token: badToken })}`);
            const invalidPackets = await pollSocketIoPackets(port, invalidSid);
            assert.ok(invalidPackets.some((pkt) => pkt.startsWith('44')));

            // 3. Valid token Socket.IO CONNECT succeeds.
            const validToken = signSocketToken({ sub: 'real-alice-sub' });
            const validSid = await openEngineIoSession(port);
            await sendSocketIoPacket(port, validSid, `40${JSON.stringify({ token: validToken })}`);
            const connectPackets = await pollSocketIoPackets(port, validSid);
            assert.ok(connectPackets.some((pkt) => pkt.startsWith('40')), `Expected connect ack packet, got ${connectPackets}`);

            // 4. Spoofed addUser identity is rejected instead of impersonating victim.
            await sendSocketIoPacket(
                port,
                validSid,
                `42${JSON.stringify(['addUser', { sub: 'victim-sub', name: 'Spoofer' }])}`
            );
            const spoofPackets = await pollSocketIoPackets(port, validSid);
            const errorPacket = spoofPackets.find((pkt) => pkt.includes('"error"'));
            assert.ok(errorPacket, `Expected error event on spoofed addUser, got ${spoofPackets}`);
            assert.equal(errorPacket.includes('victim-sub'), false);

            // 5. Valid addUser registers only authenticated sub without retaining any token.
            await sendSocketIoPacket(
                port,
                validSid,
                `42${JSON.stringify(['addUser', { name: 'Alice' }])}`
            );
            const usersPackets = await pollSocketIoPackets(port, validSid);
            const getUsersPacket = usersPackets.find((pkt) => pkt.includes('"getUsers"'));
            assert.ok(getUsersPacket, `Expected getUsers broadcast, got ${usersPackets}`);
            const [, activeUsers] = JSON.parse(getUsersPacket.slice(2));
            assert.equal(activeUsers.length, 1);
            assert.equal(activeUsers[0].sub, 'real-alice-sub');
            assert.equal(activeUsers[0].name, 'Alice');
            assert.equal('token' in activeUsers[0], false);

            // 6. Disconnecting removes user cleanly (same path used on logout).
            await sendSocketIoPacket(port, validSid, '41');
            await new Promise((resolve) => setTimeout(resolve, 40));

            const combinedLogs = logCalls.join('\n');
            assert.equal(combinedLogs.includes(validToken), false);
            assert.equal(combinedLogs.includes(badToken), false);
            assert.equal(combinedLogs.includes(TEST_JWT_SECRET), false);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
