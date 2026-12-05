const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

const ConversationUserState = require('../modal/ConversationUserState');
const { createConversationController } = require('../controller/conversation-controller');
const { createMessageController } = require('../controller/message-controller');
const { createFileController } = require('../controller/image-controller');
const { createRequireAuth } = require('../middleware/auth');
const { emitToAuthenticatedUsers } = require('../utils/socket-emitter');

const TEST_JWT_SECRET = 'clear-chat-test-secret-with-at-least-32-chars';

const getTestAuthConfig = () => ({
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: '30m',
    jwtIssuer: 'whatsapp-clone-api',
    jwtAudience: 'whatsapp-clone-client',
    googleClientId: 'test-client-id.apps.googleusercontent.com'
});

const signUserJwt = (sub) =>
    jwt.sign({}, TEST_JWT_SECRET, {
        algorithm: 'HS256',
        expiresIn: '30m',
        issuer: 'whatsapp-clone-api',
        audience: 'whatsapp-clone-client',
        subject: sub
    });

const httpJsonRequest = (port, { method = 'GET', path, token = null, body = undefined } = {}) =>
    new Promise((resolve, reject) => {
        const encodedBody = body !== undefined ? JSON.stringify(body) : undefined;
        const headers = {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            ...(encodedBody !== undefined
                ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(encodedBody) }
                : {})
        };
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try {
                    json = JSON.parse(raw);
                } catch (_err) {
                    json = null;
                }
                resolve({ statusCode: res.statusCode, headers: res.headers, body: raw, json });
            });
        });
        req.on('error', reject);
        if (encodedBody !== undefined) req.write(encodedBody);
        req.end();
    });

const httpBinaryRequest = (port, { path, token = null } = {}) =>
    new Promise((resolve, reject) => {
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method: 'GET',
            headers: token ? { Authorization: `Bearer ${token}` } : {}
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    buffer: Buffer.concat(chunks)
                });
            });
        });
        req.on('error', reject);
        req.end();
    });

const createInMemoryClearChatModels = ({
    users = [],
    conversations = [],
    messages = [],
    userStates = []
} = {}) => {
    const userDocs = users.map((u) => ({ ...u }));
    const conversationDocs = conversations.map((c) => ({ ...c }));
    const messageDocs = messages.map((m) => ({
        deletedFor: [],
        isDeletedForEveryone: false,
        read: false,
        ...m
    }));
    const stateDocs = userStates.map((s) => ({ ...s }));

    const matchesFilter = (doc, filter = {}) => {
        for (const [key, cond] of Object.entries(filter)) {
            if (key === '$or' && Array.isArray(cond)) {
                if (!cond.some((branch) => matchesFilter(doc, branch))) return false;
                continue;
            }
            const val = key.includes('.')
                ? key.split('.').reduce((acc, part) => acc?.[part], doc)
                : doc[key];

            if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date)) {
                if ('$ne' in cond) {
                    if (Array.isArray(val)) {
                        if (val.includes(cond.$ne)) return false;
                    } else if (val === cond.$ne) {
                        return false;
                    }
                }
                if ('$in' in cond && !cond.$in.includes(val)) return false;
                if ('$gt' in cond) {
                    const docMs = val ? new Date(val).getTime() : 0;
                    const condMs = new Date(cond.$gt).getTime();
                    if (!(docMs > condMs)) return false;
                }
            } else if (key === 'members' && Array.isArray(val)) {
                if (!val.includes(cond)) return false;
            } else if (String(val) !== String(cond)) {
                return false;
            }
        }
        return true;
    };

    const userModel = {
        async find(filter = {}) {
            return userDocs.filter((u) => matchesFilter(u, filter)).map((u) => ({ ...u }));
        }
    };

    const conversationModel = {
        async findById(id) {
            const doc = conversationDocs.find((c) => String(c._id) === String(id));
            return doc ? { ...doc } : null;
        },
        async findOne(filter = {}) {
            if (filter.members?.$all) {
                const required = filter.members.$all;
                const found = conversationDocs.find((c) =>
                    required.every((member) => Array.isArray(c.members) && c.members.includes(member))
                );
                return found ? { ...found } : null;
            }
            const found = conversationDocs.find((c) => matchesFilter(c, filter));
            return found ? { ...found } : null;
        },
        find(filter = {}) {
            const matched = conversationDocs.filter((c) => matchesFilter(c, filter)).map((c) => ({ ...c }));
            return {
                sort(sortObj = {}) {
                    if (sortObj.updatedAt) {
                        matched.sort((a, b) => (new Date(b.updatedAt) - new Date(a.updatedAt)) * (sortObj.updatedAt === -1 ? 1 : -1));
                    }
                    return Promise.resolve(matched);
                }
            };
        },
        async findByIdAndUpdate(id, update) {
            const doc = conversationDocs.find((c) => String(c._id) === String(id));
            if (!doc) return null;
            Object.assign(doc, update);
            return { ...doc };
        }
    };

    const conversationUserStateModel = {
        async find(filter = {}) {
            return stateDocs.filter((s) => matchesFilter(s, filter)).map((s) => ({ ...s }));
        },
        async findOne(filter = {}) {
            const found = stateDocs.find((s) => matchesFilter(s, filter));
            return found ? { ...found } : null;
        },
        async findOneAndUpdate(filter, update, options = {}) {
            let doc = stateDocs.find((s) => matchesFilter(s, filter));
            if (!doc) {
                if (!options.upsert) return null;
                doc = {
                    _id: `state-${stateDocs.length + 1}`,
                    conversationId: filter.conversationId,
                    userSub: filter.userSub,
                    clearedAt: null,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                    ...(update.$setOnInsert || {})
                };
                stateDocs.push(doc);
            }
            if (update.$max?.clearedAt) {
                const incoming = new Date(update.$max.clearedAt);
                if (!doc.clearedAt || incoming.getTime() > new Date(doc.clearedAt).getTime()) {
                    doc.clearedAt = incoming;
                }
            }
            if (update.$set) {
                Object.assign(doc, update.$set);
            }
            doc.updatedAt = new Date();
            return { ...doc };
        }
    };

    const messageModel = function MessageCtor(data) {
        return {
            ...data,
            async save() {
                const saved = {
                    _id: data._id || `msg-${messageDocs.length + 1}`,
                    deletedFor: [],
                    isDeletedForEveryone: false,
                    read: false,
                    createdAt: data.createdAt || new Date(),
                    updatedAt: data.updatedAt || new Date(),
                    ...data
                };
                messageDocs.push(saved);
                return { ...saved };
            }
        };
    };

    messageModel.find = (filter = {}) => {
        const matched = messageDocs.filter((m) => matchesFilter(m, filter)).map((m) => ({ ...m }));
        const queryLike = {
            sort(sortObj = {}) {
                if (sortObj.createdAt) {
                    const dir = sortObj.createdAt === -1 ? -1 : 1;
                    matched.sort((a, b) => (new Date(a.createdAt) - new Date(b.createdAt)) * dir);
                }
                return Promise.resolve(matched);
            },
            then(resolve, reject) {
                return Promise.resolve(matched).then(resolve, reject);
            }
        };
        return queryLike;
    };

    messageModel.findOne = (filter = {}) => {
        const matched = messageDocs.filter((m) => matchesFilter(m, filter)).map((m) => ({ ...m }));
        return {
            sort(sortObj = {}) {
                if (sortObj.createdAt) {
                    const dir = sortObj.createdAt === -1 ? -1 : 1;
                    matched.sort((a, b) => (new Date(a.createdAt) - new Date(b.createdAt)) * dir);
                }
                return Promise.resolve(matched[0] || null);
            },
            then(resolve, reject) {
                return Promise.resolve(matched[0] || null).then(resolve, reject);
            }
        };
    };

    messageModel.countDocuments = async (filter = {}) =>
        messageDocs.filter((m) => matchesFilter(m, filter)).length;

    messageModel.findById = async (id) => {
        const found = messageDocs.find((m) => String(m._id) === String(id));
        return found ? { ...found } : null;
    };

    messageModel.findOneAndUpdate = async (filter, update) => {
        const doc = messageDocs.find((m) => matchesFilter(m, filter));
        if (!doc) return null;
        if (update.$addToSet) {
            for (const [field, val] of Object.entries(update.$addToSet)) {
                doc[field] = Array.isArray(doc[field]) ? doc[field] : [];
                if (!doc[field].includes(val)) {
                    doc[field].push(val);
                }
            }
        }
        if (update.$set) {
            Object.assign(doc, update.$set);
        }
        doc.updatedAt = new Date();
        return { ...doc };
    };

    return {
        userModel,
        conversationModel,
        conversationUserStateModel,
        messageModel,
        stores: { userDocs, conversationDocs, messageDocs, stateDocs }
    };
};

describe('Part A: Per-User Clear Chat History, Sidebar Preview, Unread Isolation, and Socket Sync', () => {
    let server;
    let port;
    let emittedEvents;
    let models;
    let storedFiles;

    beforeEach(async () => {
        emittedEvents = [];
        storedFiles = new Map([
            ['65f1a0b1c2d3e4f5a6b7c8d9', {
                _id: '65f1a0b1c2d3e4f5a6b7c8d9',
                filename: 'secret.pdf',
                contentType: 'application/pdf',
                length: 11,
                buffer: Buffer.from('%PDF-1.4 ok')
            }]
        ]);

        const nowMs = Date.now();
        const t1 = new Date(nowMs - 60_000);
        const t2 = new Date(nowMs - 30_000);

        models = createInMemoryClearChatModels({
            users: [
                { _id: 'u-a', sub: 'alice-sub', name: 'Alice', email: 'alice@example.com' },
                { _id: 'u-b', sub: 'bob-sub', name: 'Bob', email: 'bob@example.com' }
            ],
            conversations: [
                {
                    _id: '507f1f77bcf86cd799439011',
                    members: ['alice-sub', 'bob-sub'],
                    message: 'How are you',
                    createdAt: new Date(nowMs - 120_000),
                    updatedAt: t2
                }
            ],
            messages: [
                {
                    _id: 'msg-1',
                    conversationId: '507f1f77bcf86cd799439011',
                    senderId: 'bob-sub',
                    receiverId: 'alice-sub',
                    type: 'file',
                    text: '',
                    attachment: {
                        fileId: '65f1a0b1c2d3e4f5a6b7c8d9',
                        url: 'https://example.com/file/65f1a0b1c2d3e4f5a6b7c8d9',
                        filename: 'secret.pdf',
                        mimeType: 'application/pdf',
                        size: 11
                    },
                    read: false,
                    createdAt: t1,
                    updatedAt: t1
                },
                {
                    _id: 'msg-2',
                    conversationId: '507f1f77bcf86cd799439011',
                    senderId: 'bob-sub',
                    receiverId: 'alice-sub',
                    type: 'text',
                    text: 'How are you',
                    read: false,
                    createdAt: t2,
                    updatedAt: t2
                }
            ]
        });

        const fakeBucket = {
            find(query) {
                return {
                    toArray: async () => {
                        const match = Array.from(storedFiles.values()).find((f) =>
                            (query._id && String(f._id) === String(query._id)) ||
                            (query.filename && f.filename === query.filename)
                        );
                        return match ? [match] : [];
                    }
                };
            },
            openDownloadStream(id) {
                const { Readable } = require('stream');
                const file = storedFiles.get(String(id));
                return Readable.from([file.buffer]);
            }
        };

        const emitToUsers = (targets, event, payload) => {
            emittedEvents.push({ targets, event, payload });
        };

        const requireAuth = createRequireAuth({ getConfig: getTestAuthConfig });
        const convController = createConversationController({
            conversationModel: models.conversationModel,
            messageModel: models.messageModel,
            userModel: models.userModel,
            conversationUserStateModel: models.conversationUserStateModel,
            emitToUsers,
            isDatabaseReady: () => true
        });
        const msgController = createMessageController({
            messageModel: models.messageModel,
            conversationModel: models.conversationModel,
            conversationUserStateModel: models.conversationUserStateModel,
            emitToUsers,
            isDatabaseReady: () => true
        });
        const fileController = createFileController({
            getBuckets: () => ({ primaryBucket: fakeBucket, legacyBucket: null }),
            getServerUrl: () => 'https://example.com',
            messageModel: models.messageModel,
            conversationUserStateModel: models.conversationUserStateModel,
            isDatabaseReady: () => true
        });

        const app = express();
        app.use(express.json());
        app.post('/conversation/add', requireAuth, convController.newConversation);
        app.post('/conversation/get', requireAuth, convController.getConversation);
        app.post('/conversation/clear/:id', requireAuth, convController.clearConversation);
        app.get('/conversations/:userId', requireAuth, convController.getUserConversations);
        app.get('/message/get/:id', requireAuth, msgController.getMessage);
        app.post('/message/add', requireAuth, msgController.newMessage);
        app.patch('/message/:messageId/delete-for-me', requireAuth, msgController.deleteMessageForMe);
        app.get('/file/:filename', requireAuth, fileController.getImage);

        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    afterEach(async () => {
        if (server) {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    it('defines unique { conversationId, userSub } index on ConversationUserState schema', () => {
        const indexes = ConversationUserState.schema.indexes();
        const hasUniquePairIndex = indexes.some(([fields, opts]) => (
            fields.conversationId === 1 &&
            fields.userSub === 1 &&
            opts?.unique === true
        ));
        assert.equal(hasUniquePairIndex, true);
    });

    it('clears chat only for caller, retains Bob history & attachment access, updates sidebar preview without stale text, calculates unread independently, and preserves new messages', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const bobToken = signUserJwt('bob-sub');
        const convId = '507f1f77bcf86cd799439011';
        const originalUpdatedAt = models.stores.conversationDocs[0].updatedAt;

        // 1. Alice clears the conversation
        const clearRes = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: aliceToken,
            // Client body should be ignored; caller comes strictly from JWT.
            body: { senderId: 'bob-sub' }
        });
        assert.equal(clearRes.statusCode, 200);
        assert.equal(clearRes.json.conversationId, convId);
        assert.equal(clearRes.json.userSub, 'alice-sub');
        assert.ok(clearRes.json.clearedAt);

        // Conversation.updatedAt, Conversation.members, Message count, and Message.read are untouched!
        assert.equal(models.stores.conversationDocs[0].updatedAt, originalUpdatedAt);
        assert.deepEqual(models.stores.conversationDocs[0].members, ['alice-sub', 'bob-sub']);
        assert.equal(models.stores.messageDocs.length, 2);
        assert.equal(models.stores.messageDocs.every((m) => m.read === false), true);

        // Real-time event emitted ONLY to Alice
        assert.equal(emittedEvents.length, 1);
        assert.deepEqual(emittedEvents[0].targets, ['alice-sub']);
        assert.equal(emittedEvents[0].event, 'chatCleared');
        assert.equal(emittedEvents[0].payload.conversationId, convId);

        // 2. Refresh / retrieve messages for Alice -> empty
        const aliceMsgsRes = await httpJsonRequest(port, {
            path: `/message/get/${convId}`,
            token: aliceToken
        });
        assert.equal(aliceMsgsRes.statusCode, 200);
        assert.deepEqual(aliceMsgsRes.json, []);

        // 3. Alice loses file access to pre-clear attachment; Bob retains complete history & file access
        const aliceFileRes = await httpBinaryRequest(port, {
            path: '/file/65f1a0b1c2d3e4f5a6b7c8d9',
            token: aliceToken
        });
        assert.equal(aliceFileRes.statusCode, 403);

        const bobMsgsRes = await httpJsonRequest(port, {
            path: `/message/get/${convId}`,
            token: bobToken
        });
        assert.equal(bobMsgsRes.statusCode, 200);
        assert.equal(bobMsgsRes.json.length, 2);
        assert.equal(bobMsgsRes.json[1].text, 'How are you');

        const bobFileRes = await httpBinaryRequest(port, {
            path: '/file/65f1a0b1c2d3e4f5a6b7c8d9',
            token: bobToken
        });
        assert.equal(bobFileRes.statusCode, 200);
        assert.equal(bobFileRes.buffer.toString('utf8'), '%PDF-1.4 ok');

        // 4. Active conversations endpoint for Alice omits cleared conversation so reload moves Bob to Start New Chat!
        const aliceConvRes = await httpJsonRequest(port, {
            path: '/conversations/alice-sub',
            token: aliceToken
        });
        assert.equal(aliceConvRes.statusCode, 200);
        assert.deepEqual(aliceConvRes.json, []);
        assert.equal(aliceConvRes.body.includes('How are you'), false);

        // Bob's sidebar preview remains completely unaffected with original history
        const bobConvRes = await httpJsonRequest(port, {
            path: '/conversations/bob-sub',
            token: bobToken
        });
        assert.equal(bobConvRes.statusCode, 200);
        assert.equal(bobConvRes.json.length, 1);
        assert.equal(bobConvRes.json[0].lastMessage.text, 'How are you');

        // 5. Re-selecting Bob reuses existing conversationId without creating a duplicate Conversation record
        const addAgainRes = await httpJsonRequest(port, {
            method: 'POST',
            path: '/conversation/add',
            token: aliceToken,
            body: { senderId: 'alice-sub', receiverId: 'bob-sub' }
        });
        assert.equal(addAgainRes.statusCode, 200);
        assert.equal(addAgainRes.json, 'Conversation already exists');
        assert.equal(models.stores.conversationDocs.length, 1);

        const getExistingConvRes = await httpJsonRequest(port, {
            method: 'POST',
            path: '/conversation/get',
            token: aliceToken,
            body: { senderId: 'alice-sub', receiverId: 'bob-sub' }
        });
        assert.equal(getExistingConvRes.statusCode, 200);
        assert.equal(getExistingConvRes.json._id, convId);

        // 6. New message sent strictly after clearedAt appears normally to BOTH users + independent unread + promotes back into Your Chats
        await new Promise((resolve) => setTimeout(resolve, 15));
        const newMsgRes = await httpJsonRequest(port, {
            method: 'POST',
            path: '/message/add',
            token: aliceToken,
            body: {
                conversationId: convId,
                senderId: 'alice-sub',
                receiverId: 'bob-sub',
                type: 'text',
                text: 'Fresh greeting after clear'
            }
        });
        assert.equal(newMsgRes.statusCode, 200);
        assert.equal(models.stores.conversationDocs.length, 1);

        const aliceMsgsAfter = await httpJsonRequest(port, {
            path: `/message/get/${convId}`,
            token: aliceToken
        });
        assert.equal(aliceMsgsAfter.json.length, 1);
        assert.equal(aliceMsgsAfter.json[0].text, 'Fresh greeting after clear');

        const bobMsgsAfter = await httpJsonRequest(port, {
            path: `/message/get/${convId}`,
            token: bobToken
        });
        assert.equal(bobMsgsAfter.json.length, 3);

        // Unread counts & promoted sidebar preview
        const aliceConvAfter = await httpJsonRequest(port, {
            path: '/conversations/alice-sub',
            token: aliceToken
        });
        assert.equal(aliceConvAfter.json.length, 1);
        assert.equal(aliceConvAfter.json[0].lastMessage.text, 'Fresh greeting after clear');
        assert.equal(aliceConvAfter.json[0].unreadCount, 0);

        const bobConvAfter = await httpJsonRequest(port, {
            path: '/conversations/bob-sub',
            token: bobToken
        });
        assert.equal(bobConvAfter.json[0].lastMessage.text, 'Fresh greeting after clear');
        assert.equal(bobConvAfter.json[0].unreadCount, 1);

        // 7. Delete-for-me on post-clear message preserves visible tombstone summary rather than hiding chat
        const delForMeRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: `/message/${newMsgRes.json._id}/delete-for-me`,
            token: aliceToken
        });
        assert.equal(delForMeRes.statusCode, 200);

        const aliceConvAfterDeleteForMe = await httpJsonRequest(port, {
            path: '/conversations/alice-sub',
            token: aliceToken
        });
        assert.equal(aliceConvAfterDeleteForMe.json.length, 1);
        assert.deepEqual(aliceConvAfterDeleteForMe.json[0].lastMessage.deletedFor, ['alice-sub']);
    });

    it('rejects unauthenticated callers and non-participants, handles 404, and safely deduplicates repeated clear calls', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const charlieToken = signUserJwt('charlie-sub');
        const convId = '507f1f77bcf86cd799439011';

        const unauthRes = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`
        });
        assert.equal(unauthRes.statusCode, 401);

        const nonMemberRes = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: charlieToken
        });
        assert.equal(nonMemberRes.statusCode, 403);

        const notFoundRes = await httpJsonRequest(port, {
            method: 'POST',
            path: '/conversation/clear/507f1f77bcf86cd799439099',
            token: aliceToken
        });
        assert.equal(notFoundRes.statusCode, 404);

        const dup1 = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: aliceToken
        });
        const dup2 = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: aliceToken
        });
        assert.equal(dup1.statusCode, 200);
        assert.equal(dup2.statusCode, 200);
        assert.equal(models.stores.stateDocs.length, 1);
        assert.ok(new Date(dup2.json.clearedAt) >= new Date(dup1.json.clearedAt));
    });

    it('delivers chatCleared Socket.IO event only to caller sockets via emitToAuthenticatedUsers', () => {
        const delivered = [];
        const mockSockets = new Map([
            ['sock-a1', {
                user: { sub: 'alice-sub' },
                data: { authExpiresAt: Date.now() + 60_000 },
                emit: (ev, payload) => delivered.push({ id: 'sock-a1', ev, payload }),
                disconnect: () => {}
            }],
            ['sock-a2', {
                user: { sub: 'alice-sub' },
                data: { authExpiresAt: Date.now() + 60_000 },
                emit: (ev, payload) => delivered.push({ id: 'sock-a2', ev, payload }),
                disconnect: () => {}
            }],
            ['sock-b1', {
                user: { sub: 'bob-sub' },
                data: { authExpiresAt: Date.now() + 60_000 },
                emit: (ev, payload) => delivered.push({ id: 'sock-b1', ev, payload }),
                disconnect: () => {}
            }]
        ]);

        const count = emitToAuthenticatedUsers(
            ['alice-sub'],
            'chatCleared',
            { conversationId: 'conv-1', userSub: 'alice-sub', clearedAt: '2026-12-05T12:00:00.000Z' },
            { ioInstance: { sockets: { sockets: mockSockets } } }
        );

        assert.equal(count, 2);
        assert.deepEqual(delivered.map((d) => d.id), ['sock-a1', 'sock-a2']);
        assert.equal(delivered.some((d) => d.id === 'sock-b1'), false);
    });
});
