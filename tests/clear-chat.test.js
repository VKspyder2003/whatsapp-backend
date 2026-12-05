const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const jwt = require('jsonwebtoken');

const Conversation = require('../modal/Conversation');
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
    const conversationDocs = conversations.map((c) => ({ historyGeneration: 0, ...c }));
    const messageDocs = messages.map((m) => ({
        deletedFor: [],
        isDeletedForEveryone: false,
        read: false,
        ...m
    }));
    const stateDocs = userStates.map((s) => ({ purgeAckGeneration: null, ...s }));
    let convSeq = 100;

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
                if ('$exists' in cond) {
                    const exists = val !== undefined;
                    if (exists !== cond.$exists) return false;
                }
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
                if ('$all' in cond && Array.isArray(cond.$all)) {
                    if (!Array.isArray(val) || !cond.$all.every((item) => val.includes(item))) return false;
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

    const conversationModel = function ConversationCtor(data) {
        return {
            ...data,
            async save() {
                if (
                    data.memberPairKey &&
                    conversationDocs.some((c) => c.memberPairKey === data.memberPairKey)
                ) {
                    const dupErr = new Error('E11000 duplicate key error collection: conversations index: memberPairKey_1');
                    dupErr.code = 11000;
                    throw dupErr;
                }
                convSeq += 1;
                const saved = {
                    _id: data._id || `507f1f77bcf86cd799439${convSeq}`,
                    historyGeneration: 0,
                    createdAt: new Date(),
                    updatedAt: new Date(),
                    ...data
                };
                conversationDocs.push(saved);
                return { ...saved };
            }
        };
    };

    conversationModel.findById = async (id) => {
        const doc = conversationDocs.find((c) => String(c._id) === String(id));
        return doc ? { ...doc } : null;
    };

    conversationModel.findOne = async (filter = {}) => {
        const found = conversationDocs.find((c) => matchesFilter(c, filter));
        return found ? { ...found } : null;
    };

    conversationModel.find = (filter = {}) => {
        const matched = conversationDocs.filter((c) => matchesFilter(c, filter)).map((c) => ({ ...c }));
        return {
            sort(sortObj = {}) {
                if (sortObj.updatedAt) {
                    matched.sort((a, b) => (new Date(b.updatedAt) - new Date(a.updatedAt)) * (sortObj.updatedAt === -1 ? 1 : -1));
                }
                return Promise.resolve(matched);
            }
        };
    };

    conversationModel.findByIdAndUpdate = async (id, update) => {
        const doc = conversationDocs.find((c) => String(c._id) === String(id));
        if (!doc) return null;
        if (update.$inc) {
            for (const [k, v] of Object.entries(update.$inc)) {
                doc[k] = (Number(doc[k]) || 0) + Number(v);
            }
        }
        if (update.$set) {
            Object.assign(doc, update.$set);
        } else if (!update.$inc) {
            Object.assign(doc, update);
        }
        return { ...doc };
    };

    conversationModel.findOneAndDelete = async (filter = {}) => {
        const idx = conversationDocs.findIndex((c) => matchesFilter(c, filter));
        if (idx === -1) return null;
        const [removed] = conversationDocs.splice(idx, 1);
        return { ...removed };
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
                    purgeAckGeneration: null,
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
        },
        async deleteMany(filter = {}) {
            let deletedCount = 0;
            for (let i = stateDocs.length - 1; i >= 0; i -= 1) {
                if (matchesFilter(stateDocs[i], filter)) {
                    stateDocs.splice(i, 1);
                    deletedCount += 1;
                }
            }
            return { deletedCount };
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

    messageModel.deleteMany = async (filter = {}) => {
        let deletedCount = 0;
        for (let i = messageDocs.length - 1; i >= 0; i -= 1) {
            if (matchesFilter(messageDocs[i], filter)) {
                messageDocs.splice(i, 1);
                deletedCount += 1;
            }
        }
        return { deletedCount };
    };

    return {
        userModel,
        conversationModel,
        conversationUserStateModel,
        messageModel,
        stores: { userDocs, conversationDocs, messageDocs, stateDocs }
    };
};

describe('Part A & Mutual Clear: Per-User Clear Chat, Generation Fencing, Atomic Purge, GridFS Cleanup, and Socket Sync', () => {
    let server;
    let port;
    let emittedEvents;
    let models;
    let storedFiles;
    let gridFsDeleteCalls;
    let failGridFsDeleteForIds;

    beforeEach(async () => {
        emittedEvents = [];
        gridFsDeleteCalls = [];
        failGridFsDeleteForIds = new Set();

        storedFiles = new Map([
            ['65f1a0b1c2d3e4f5a6b7c8d9', {
                _id: '65f1a0b1c2d3e4f5a6b7c8d9',
                filename: 'secret.pdf',
                contentType: 'application/pdf',
                length: 11,
                buffer: Buffer.from('%PDF-1.4 ok')
            }],
            ['65f1a0b1c2d3e4f5a6b7c8da', {
                _id: '65f1a0b1c2d3e4f5a6b7c8da',
                filename: 'shared.pdf',
                contentType: 'application/pdf',
                length: 13,
                buffer: Buffer.from('%PDF-1.4 same')
            }]
        ]);

        const nowMs = Date.now();
        const t1 = new Date(nowMs - 60_000);
        const t2 = new Date(nowMs - 30_000);

        models = createInMemoryClearChatModels({
            users: [
                { _id: 'u-a', sub: 'alice-sub', name: 'Alice', email: 'alice@example.com' },
                { _id: 'u-b', sub: 'bob-sub', name: 'Bob', email: 'bob@example.com' },
                { _id: 'u-c', sub: 'charlie-sub', name: 'Charlie', email: 'charlie@example.com' }
            ],
            conversations: [
                {
                    _id: '507f1f77bcf86cd799439011',
                    members: ['alice-sub', 'bob-sub'],
                    memberPairKey: 'alice-sub:bob-sub',
                    historyGeneration: 5,
                    message: 'How are you',
                    createdAt: new Date(nowMs - 120_000),
                    updatedAt: t2
                },
                {
                    _id: '507f1f77bcf86cd799439022',
                    members: ['alice-sub', 'charlie-sub'],
                    memberPairKey: 'alice-sub:charlie-sub',
                    historyGeneration: 1,
                    message: 'Shared file ref',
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
                    _id: 'msg-shared-ref-ab',
                    conversationId: '507f1f77bcf86cd799439011',
                    senderId: 'bob-sub',
                    receiverId: 'alice-sub',
                    type: 'file',
                    text: '',
                    attachment: {
                        fileId: '65f1a0b1c2d3e4f5a6b7c8da',
                        url: 'https://example.com/file/65f1a0b1c2d3e4f5a6b7c8da',
                        filename: 'shared.pdf',
                        mimeType: 'application/pdf',
                        size: 13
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
                },
                {
                    _id: 'msg-shared-ref-ac',
                    conversationId: '507f1f77bcf86cd799439022',
                    senderId: 'charlie-sub',
                    receiverId: 'alice-sub',
                    type: 'file',
                    text: '',
                    attachment: {
                        fileId: '65f1a0b1c2d3e4f5a6b7c8da',
                        url: 'https://example.com/file/65f1a0b1c2d3e4f5a6b7c8da',
                        filename: 'shared.pdf',
                        mimeType: 'application/pdf',
                        size: 13
                    },
                    read: false,
                    createdAt: t1,
                    updatedAt: t1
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
            },
            async delete(id) {
                const strId = String(id);
                if (failGridFsDeleteForIds.has(strId)) {
                    throw new Error(`Simulated GridFS delete error for ${strId}`);
                }
                gridFsDeleteCalls.push(strId);
                storedFiles.delete(strId);
            }
        };

        const emitToUsers = (targets, event, payload) => {
            emittedEvents.push({ targets, event, payload });
        };

        const requireAuth = createRequireAuth({ getConfig: getTestAuthConfig });
        const { cleanupUnreferencedGridFsFile } = require('../controller/image-controller');
        const convController = createConversationController({
            conversationModel: models.conversationModel,
            messageModel: models.messageModel,
            userModel: models.userModel,
            conversationUserStateModel: models.conversationUserStateModel,
            emitToUsers,
            cleanupAttachmentFile: (args) =>
                cleanupUnreferencedGridFsFile({
                    ...args,
                    getBuckets: () => ({ primaryBucket: fakeBucket, legacyBucket: null }),
                    isDatabaseReady: () => true
                }),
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

    it('defines unique indexes on ConversationUserState { conversationId, userSub } and Conversation { memberPairKey }', () => {
        const stateIndexes = ConversationUserState.schema.indexes();
        const hasUniquePairIndex = stateIndexes.some(([fields, opts]) => (
            fields.conversationId === 1 &&
            fields.userSub === 1 &&
            opts?.unique === true
        ));
        assert.equal(hasUniquePairIndex, true);

        const convIndexes = Conversation.schema.indexes();
        const hasUniqueMemberPairIndex = convIndexes.some(([fields, opts]) => (
            fields.memberPairKey === 1 &&
            opts?.unique === true &&
            opts?.sparse === true
        ));
        assert.equal(hasUniqueMemberPairIndex, true);
    });

    it('keeps shared records when only A clears, advances historyGeneration only for normal messages, blocks premature purge on generation mismatch, and permanently deletes on mutual clear', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const bobToken = signUserJwt('bob-sub');
        const convId = '507f1f77bcf86cd799439011';

        // 1. A clears generation 5 -> B has NOT cleared -> conversationDeleted: false
        const clearA1 = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: aliceToken
        });
        assert.equal(clearA1.statusCode, 200);
        assert.equal(clearA1.json.success, true);
        assert.equal(clearA1.json.conversationDeleted, false);

        // Conversation, messages, and attachments stay intact for B
        assert.equal(models.stores.conversationDocs.length, 2);
        assert.equal(models.stores.messageDocs.length, 4);
        assert.equal(emittedEvents.length, 1);
        assert.deepEqual(emittedEvents[0].targets, ['alice-sub']);
        assert.equal(emittedEvents[0].event, 'chatCleared');

        // Alice sidebar omits cleared chat; Alice cannot read pre-clear secret.pdf; Bob retains full history & secret.pdf
        const aliceConv1 = await httpJsonRequest(port, { path: '/conversations/alice-sub', token: aliceToken });
        assert.equal(aliceConv1.json.some((s) => s.conversation._id === convId), false);
        const aliceFile1 = await httpBinaryRequest(port, { path: '/file/65f1a0b1c2d3e4f5a6b7c8d9', token: aliceToken });
        assert.equal(aliceFile1.statusCode, 403);
        const bobFile1 = await httpBinaryRequest(port, { path: '/file/65f1a0b1c2d3e4f5a6b7c8d9', token: bobToken });
        assert.equal(bobFile1.statusCode, 200);

        // 2. Incognito message does NOT advance historyGeneration (remains 5)
        const incogRes = await httpJsonRequest(port, {
            method: 'POST',
            path: '/message/add',
            token: aliceToken,
            body: { conversationId: convId, senderId: 'alice-sub', receiverId: 'bob-sub', text: 'secret', isIncognito: true }
        });
        assert.equal(incogRes.statusCode, 200);
        assert.equal(models.stores.conversationDocs.find((c) => c._id === convId).historyGeneration, 5);

        // 3. Normal message advances generation 5 -> 6 without resetting A's clearedAt
        await new Promise((r) => setTimeout(r, 15));
        const newMsgRes = await httpJsonRequest(port, {
            method: 'POST',
            path: '/message/add',
            token: aliceToken,
            body: { conversationId: convId, senderId: 'alice-sub', receiverId: 'bob-sub', type: 'text', text: 'Gen 6 message' }
        });
        assert.equal(newMsgRes.statusCode, 200);
        assert.equal(models.stores.conversationDocs.find((c) => c._id === convId).historyGeneration, 6);
        // Old cleared messages remain hidden to Alice; only Gen 6 message is visible!
        const aliceMsgsGen6 = await httpJsonRequest(port, { path: `/message/get/${convId}`, token: aliceToken });
        assert.equal(aliceMsgsGen6.json.length, 1);
        assert.equal(aliceMsgsGen6.json[0].text, 'Gen 6 message');

        // 4. B now clears generation 6 -> NO permanent deletion because A only acknowledged generation 5!
        const clearB6 = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: bobToken
        });
        assert.equal(clearB6.statusCode, 200);
        assert.equal(clearB6.json.conversationDeleted, false);
        assert.equal(models.stores.conversationDocs.some((c) => c._id === convId), true);
        assert.equal(models.stores.messageDocs.some((m) => m.conversationId === convId), true);

        // Delete-for-me on unrelated conv still works normally
        const delForMeRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-shared-ref-ac/delete-for-me',
            token: aliceToken
        });
        assert.equal(delForMeRes.statusCode, 200);

        // 5. A now clears generation 6 -> mutual ack on generation 6 -> permanent cleanup!
        emittedEvents.length = 0;
        const clearA6 = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: aliceToken
        });
        assert.equal(clearA6.statusCode, 200);
        assert.equal(clearA6.json.success, true);
        assert.equal(clearA6.json.conversationDeleted, true);
        assert.equal(clearA6.json.conversationId, convId);

        // Conversation, messages, and ConversationUserStates for convId are permanently deleted
        assert.equal(models.stores.conversationDocs.some((c) => c._id === convId), false);
        assert.equal(models.stores.messageDocs.some((m) => m.conversationId === convId), false);
        assert.equal(models.stores.stateDocs.some((s) => String(s.conversationId) === convId), false);

        // Unreferenced secret.pdf WAS deleted from GridFS; shared shared.pdf referenced by msg-shared-ref-ac WAS preserved!
        assert.equal(storedFiles.has('65f1a0b1c2d3e4f5a6b7c8d9'), false);
        assert.equal(storedFiles.has('65f1a0b1c2d3e4f5a6b7c8da'), true);
        assert.deepEqual(gridFsDeleteCalls, ['65f1a0b1c2d3e4f5a6b7c8d9']);

        // Old secret.pdf URL cannot be retrieved after deletion
        const deletedFileRes = await httpBinaryRequest(port, { path: '/file/65f1a0b1c2d3e4f5a6b7c8d9', token: bobToken });
        assert.equal(deletedFileRes.statusCode, 404);

        // Socket.IO conversationDeleted emitted ONLY to both participants with minimal payload
        const deletedBroadcast = emittedEvents.find((e) => e.event === 'conversationDeleted');
        assert.ok(deletedBroadcast);
        assert.deepEqual([...deletedBroadcast.targets].sort(), ['alice-sub', 'bob-sub']);
        assert.deepEqual(deletedBroadcast.payload, { conversationId: convId, reason: 'mutual-clear' });

        // 6. Selecting Bob again creates a fresh conversation with a brand-new ID and prevents duplicates under concurrent POST /conversation/add
        const [recreate1, recreate2] = await Promise.all([
            httpJsonRequest(port, {
                method: 'POST',
                path: '/conversation/add',
                token: aliceToken,
                body: { senderId: 'alice-sub', receiverId: 'bob-sub' }
            }),
            httpJsonRequest(port, {
                method: 'POST',
                path: '/conversation/add',
                token: bobToken,
                body: { senderId: 'bob-sub', receiverId: 'alice-sub' }
            })
        ]);
        assert.equal(recreate1.statusCode, 200);
        assert.equal(recreate2.statusCode, 200);
        const abConvs = models.stores.conversationDocs.filter(
            (c) => c.members.includes('alice-sub') && c.members.includes('bob-sub')
        );
        assert.equal(abConvs.length, 1);
        assert.notEqual(abConvs[0]._id, convId);
        assert.equal(abConvs[0].historyGeneration, 0);
    });

    it('handles concurrent Clear Chat requests safely without duplicate deletion errors and isolates GridFS failures safely', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const bobToken = signUserJwt('bob-sub');
        const charlieToken = signUserJwt('charlie-sub');
        const convId = '507f1f77bcf86cd799439011';

        // Non-participant cannot clear or trigger deletion
        const nonMemberRes = await httpJsonRequest(port, {
            method: 'POST',
            path: `/conversation/clear/${convId}`,
            token: charlieToken
        });
        assert.equal(nonMemberRes.statusCode, 403);
        assert.equal(models.stores.conversationDocs.some((c) => c._id === convId), true);

        // Simulate GridFS deletion failure for secret.pdf
        failGridFsDeleteForIds.add('65f1a0b1c2d3e4f5a6b7c8d9');

        // Concurrent mutual clears from Alice and Bob at generation 5
        const [resA, resB] = await Promise.all([
            httpJsonRequest(port, { method: 'POST', path: `/conversation/clear/${convId}`, token: aliceToken }),
            httpJsonRequest(port, { method: 'POST', path: `/conversation/clear/${convId}`, token: bobToken })
        ]);
        assert.equal(resA.statusCode, 200);
        assert.equal(resB.statusCode, 200);
        assert.equal(resA.json.conversationDeleted || resB.json.conversationDeleted, true);
        assert.equal(models.stores.conversationDocs.some((c) => c._id === convId), false);
        assert.equal(models.stores.messageDocs.some((m) => m.conversationId === convId), false);
        assert.equal(models.stores.stateDocs.some((s) => String(s.conversationId) === convId), false);

        // Even though GridFS object remained due to delete error, authenticated /file/:filename refuses access (403)
        assert.equal(storedFiles.has('65f1a0b1c2d3e4f5a6b7c8d9'), true);
        const orphanFetchRes = await httpBinaryRequest(port, { path: '/file/65f1a0b1c2d3e4f5a6b7c8d9', token: aliceToken });
        assert.equal(orphanFetchRes.statusCode, 403);
    });

    it('aborts permanent cleanup cleanly when database cannot guarantee transactional atomicity', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const bobToken = signUserJwt('bob-sub');
        const convId = '507f1f77bcf86cd799439011';

        const requireAuth = createRequireAuth({ getConfig: getTestAuthConfig });
        const unsupportedTxConvController = createConversationController({
            conversationModel: models.conversationModel,
            messageModel: models.messageModel,
            userModel: models.userModel,
            conversationUserStateModel: models.conversationUserStateModel,
            emitToUsers: () => {},
            runInTransaction: async () => {
                // Force atomic guard mismatch simulating concurrent generation advance
                await models.conversationModel.findByIdAndUpdate(convId, { $inc: { historyGeneration: 1 } });
                return { deleted: false, abortReason: 'generation_changed', collectedAttachments: [], members: ['alice-sub', 'bob-sub'] };
            },
            isDatabaseReady: () => true
        });

        const txApp = express();
        txApp.use(express.json());
        txApp.post('/conversation/clear/:id', requireAuth, unsupportedTxConvController.clearConversation);
        const txServer = http.createServer(txApp);
        await new Promise((resolve) => txServer.listen(0, '127.0.0.1', resolve));
        const txPort = txServer.address().port;

        try {
            await httpJsonRequest(txPort, { method: 'POST', path: `/conversation/clear/${convId}`, token: aliceToken });
            const resB = await httpJsonRequest(txPort, { method: 'POST', path: `/conversation/clear/${convId}`, token: bobToken });
            assert.equal(resB.statusCode, 200);
            assert.equal(resB.json.conversationDeleted, false);
            assert.equal(models.stores.conversationDocs.some((c) => c._id === convId), true);
            assert.equal(models.stores.messageDocs.some((m) => m.conversationId === convId), true);
        } finally {
            await new Promise((resolve) => txServer.close(resolve));
        }
    });
});
