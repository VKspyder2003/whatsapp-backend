const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable, Writable } = require('node:stream');
const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const { createRequireAuth, createRequireSocketAuth } = require('../middleware/auth');
const { createMessageController } = require('../controller/message-controller');
const { createConversationController } = require('../controller/conversation-controller');
const { createFileController, cleanupUnreferencedGridFsFile } = require('../controller/image-controller');
const { messageReferencesFile } = require('../utils/message-utils');
const { emitToAuthenticatedUsers } = require('../utils/socket-emitter');
const Message = require('../modal/Message');

const TEST_JWT_SECRET = 'deletion-test-jwt-secret-with-at-least-32-chars';
const TEST_GOOGLE_CLIENT_ID = 'deletion-client.apps.googleusercontent.com';

const signUserJwt = (sub, { expiresIn = '30m', extraPayload = {} } = {}) =>
    jwt.sign(extraPayload, TEST_JWT_SECRET, {
        algorithm: 'HS256',
        expiresIn,
        issuer: 'whatsapp-clone-api',
        audience: 'whatsapp-clone-client',
        subject: sub
    });

const createTestConfig = () => ({
    jwtSecret: TEST_JWT_SECRET,
    jwtExpiresIn: '30m',
    jwtIssuer: 'whatsapp-clone-api',
    jwtAudience: 'whatsapp-clone-client',
    googleClientId: TEST_GOOGLE_CLIENT_ID
});

const createInMemoryGridFsBucket = () => {
    let files = [];
    return {
        get files() {
            return files;
        },
        seedFile({ _id = new mongoose.Types.ObjectId(), filename, contentType, originalName, buffer }) {
            files.push({
                _id,
                filename,
                contentType,
                metadata: { originalName, mimeType: contentType, size: buffer.length },
                length: buffer.length,
                buffer
            });
            return _id;
        },
        find(query = {}) {
            const matches = files.filter((file) => {
                if (query._id) return String(file._id) === String(query._id);
                if (query.filename) return file.filename === query.filename;
                return true;
            });
            return { toArray: async () => matches };
        },
        openDownloadStream(id) {
            const found = files.find((file) => String(file._id) === String(id));
            if (!found) {
                return new Readable({
                    read() {
                        this.destroy(new Error('File not found'));
                    }
                });
            }
            return Readable.from(found.buffer);
        },
        openUploadStream(filename, options = {}) {
            const chunks = [];
            const id = new mongoose.Types.ObjectId();
            const stream = new Writable({
                write(chunk, _enc, cb) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    cb();
                }
            });
            stream.id = id;
            stream.on('finish', () => {
                const buffer = Buffer.concat(chunks);
                files.push({
                    _id: id,
                    filename,
                    contentType: options.contentType,
                    metadata: options.metadata,
                    length: buffer.length,
                    buffer
                });
            });
            return stream;
        },
        async delete(id) {
            files = files.filter((file) => String(file._id) !== String(id));
        }
    };
};

const createInMemoryModels = ({ users = [], conversations = [], messages = [] } = {}) => {
    const userDocs = users.map((u) => ({ ...u }));
    const conversationDocs = conversations.map((c) => ({ ...c }));
    const messageDocs = messages.map((m) => ({
        deletedFor: [],
        isDeletedForEveryone: false,
        deletedAt: null,
        deletedBy: null,
        read: false,
        ...m
    }));

    const matchesQuery = (doc, query = {}) => {
        if (query._id !== undefined && String(doc._id) !== String(query._id)) return false;
        if (query.conversationId !== undefined && String(doc.conversationId) !== String(query.conversationId)) return false;
        if (query.senderId !== undefined && doc.senderId !== query.senderId) return false;
        if (query.receiverId !== undefined && doc.receiverId !== query.receiverId) return false;
        if (query.isDeletedForEveryone?.$ne !== undefined && doc.isDeletedForEveryone === query.isDeletedForEveryone.$ne) {
            return false;
        }
        if (query.deletedFor?.$ne !== undefined && Array.isArray(doc.deletedFor) && doc.deletedFor.includes(query.deletedFor.$ne)) {
            return false;
        }
        if (query.read?.$ne !== undefined && doc.read === query.read.$ne) {
            return false;
        }
        if (query.members !== undefined && (!Array.isArray(doc.members) || !doc.members.includes(query.members))) {
            return false;
        }
        if (query.sub?.$in && !query.sub.$in.includes(doc.sub)) {
            return false;
        }
        if (Array.isArray(query.$or)) {
            const orMatched = query.$or.some((clause) => {
                if (clause.senderId && doc.senderId === clause.senderId) return true;
                if (clause.receiverId && doc.receiverId === clause.receiverId) return true;
                if (clause['attachment.fileId'] && doc.attachment?.fileId === clause['attachment.fileId']) return true;
                if (clause['attachment.url'] instanceof RegExp && clause['attachment.url'].test(doc.attachment?.url || '')) return true;
                if (clause.type && clause.text instanceof RegExp && doc.type === clause.type && clause.text.test(doc.text || '')) return true;
                return false;
            });
            if (!orMatched) return false;
        }
        return true;
    };

    const wrapSort = (itemsPromise) => ({
        sort(sortSpec) {
            return itemsPromise.then((items) => {
                const copy = [...items];
                const [field, dir] = Object.entries(sortSpec)[0];
                copy.sort((a, b) => {
                    const diff = new Date(a[field]).getTime() - new Date(b[field]).getTime();
                    return dir < 0 ? -diff : diff;
                });
                return copy;
            });
        },
        then(onFulfilled, onRejected) {
            return itemsPromise.then(onFulfilled, onRejected);
        }
    });

    const wrapSingleSort = (itemsPromise) => ({
        sort(sortSpec) {
            return itemsPromise.then((items) => {
                if (items.length === 0) return null;
                const copy = [...items];
                const [field, dir] = Object.entries(sortSpec)[0];
                copy.sort((a, b) => {
                    const diff = new Date(a[field]).getTime() - new Date(b[field]).getTime();
                    return dir < 0 ? -diff : diff;
                });
                return copy[0];
            });
        },
        then(onFulfilled, onRejected) {
            return itemsPromise.then((items) => items[0] || null).then(onFulfilled, onRejected);
        }
    });

    return {
        userDocs,
        conversationDocs,
        messageDocs,
        userModel: {
            async find(query = {}) {
                return userDocs.filter((u) => matchesQuery(u, query));
            }
        },
        conversationModel: {
            async findById(id) {
                return conversationDocs.find((c) => String(c._id) === String(id)) || null;
            },
            find(query = {}) {
                return wrapSort(Promise.resolve(conversationDocs.filter((c) => matchesQuery(c, query))));
            }
        },
        messageModel: {
            async findById(id) {
                return messageDocs.find((m) => String(m._id) === String(id)) || null;
            },
            find(query = {}) {
                return wrapSort(Promise.resolve(messageDocs.filter((m) => matchesQuery(m, query))));
            },
            findOne(query = {}) {
                return wrapSingleSort(Promise.resolve(messageDocs.filter((m) => matchesQuery(m, query))));
            },
            async countDocuments(query = {}) {
                return messageDocs.filter((m) => matchesQuery(m, query)).length;
            },
            async findOneAndUpdate(query, update, _options = {}) {
                const idx = messageDocs.findIndex((m) => matchesQuery(m, query));
                if (idx === -1) return null;

                const next = { ...messageDocs[idx] };
                if (update.$addToSet?.deletedFor) {
                    const list = Array.isArray(next.deletedFor) ? [...next.deletedFor] : [];
                    if (!list.includes(update.$addToSet.deletedFor)) {
                        list.push(update.$addToSet.deletedFor);
                    }
                    next.deletedFor = list;
                }
                if (update.$set) {
                    Object.assign(next, update.$set);
                }
                if (update.$unset?.attachment) {
                    delete next.attachment;
                }
                messageDocs[idx] = next;
                return next;
            }
        }
    };
};

const httpJsonRequest = (port, { method = 'GET', path = '/', token = null, body = undefined } = {}) =>
    new Promise((resolve, reject) => {
        const serialized = body !== undefined ? JSON.stringify(body) : null;
        const req = http.request({
            hostname: '127.0.0.1',
            port,
            path,
            method,
            headers: {
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
                ...(serialized !== null ? {
                    'Content-Type': 'application/json',
                    'Content-Length': Buffer.byteLength(serialized)
                } : {})
            }
        }, (res) => {
            const chunks = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => {
                const rawBuffer = Buffer.concat(chunks);
                const text = rawBuffer.toString('utf8');
                let json = null;
                try {
                    json = JSON.parse(text);
                } catch (_err) {
                    json = null;
                }
                resolve({ statusCode: res.statusCode, headers: res.headers, rawBuffer, text, json });
            });
        });
        req.on('error', reject);
        if (serialized !== null) req.write(serialized);
        req.end();
    });

describe('Backend Message Deletion, Persistence, Attachment Authorization, and Socket.IO Sync', () => {
    let bucket;
    let legacyBucket;
    let models;
    let emittedEvents;
    let server;
    let port;

    const mountApp = ({
        bucketInstance = bucket,
        modelStore = models
    } = {}) => {
        const requireAuth = createRequireAuth({ getConfig: createTestConfig });

        const cleanupAttachmentFile = (opts) => cleanupUnreferencedGridFsFile({
            ...opts,
            getBuckets: () => ({ primaryBucket: bucketInstance, legacyBucket })
        });

        const msgController = createMessageController({
            messageModel: modelStore.messageModel,
            conversationModel: modelStore.conversationModel,
            cleanupAttachmentFile,
            emitToUsers: (targetSubs, event, payload) => {
                emittedEvents.push({ targetSubs: [...targetSubs], event, payload });
            }
        });

        const convController = createConversationController({
            conversationModel: modelStore.conversationModel,
            messageModel: modelStore.messageModel,
            userModel: modelStore.userModel
        });

        const fileController = createFileController({
            getBuckets: () => ({ primaryBucket: bucketInstance, legacyBucket }),
            getServerUrl: () => `http://127.0.0.1:${port}`,
            messageModel: modelStore.messageModel
        });

        const app = express();
        app.use(express.json());
        app.get('/conversations/:userId', requireAuth, convController.getUserConversations);
        app.get('/message/get/:id', requireAuth, msgController.getMessage);
        app.patch('/message/:messageId/delete-for-me', requireAuth, msgController.deleteMessageForMe);
        app.patch('/message/:messageId/delete-for-everyone', requireAuth, msgController.deleteMessageForEveryone);
        app.get('/file/:filename', requireAuth, fileController.getImage);
        return app;
    };

    beforeEach(async () => {
        bucket = createInMemoryGridFsBucket();
        legacyBucket = createInMemoryGridFsBucket();
        emittedEvents = [];

        const fileId1 = new mongoose.Types.ObjectId('650f1f77bcf86cd799439101');
        const sharedFileId = new mongoose.Types.ObjectId('650f1f77bcf86cd799439202');

        bucket.seedFile({
            _id: fileId1,
            filename: 'exclusive.pdf',
            contentType: 'application/pdf',
            originalName: 'exclusive.pdf',
            buffer: Buffer.from('%PDF-1.4 exclusive')
        });
        bucket.seedFile({
            _id: sharedFileId,
            filename: 'shared.png',
            contentType: 'image/png',
            originalName: 'shared.png',
            buffer: Buffer.from('PNG_SHARED_BYTES')
        });

        models = createInMemoryModels({
            users: [
                { sub: 'alice-sub', name: 'Alice', email: 'alice@example.com' },
                { sub: 'bob-sub', name: 'Bob', email: 'bob@example.com' },
                { sub: 'charlie-sub', name: 'Charlie', email: 'charlie@example.com' }
            ],
            conversations: [
                {
                    _id: 'conv-ab',
                    members: ['alice-sub', 'bob-sub'],
                    message: 'Latest note',
                    updatedAt: new Date('2026-12-05T10:30:00.000Z')
                },
                {
                    _id: 'conv-ac',
                    members: ['alice-sub', 'charlie-sub'],
                    message: 'Shared picture',
                    updatedAt: new Date('2026-12-05T10:20:00.000Z')
                }
            ],
            messages: [
                {
                    _id: 'msg-old-alice',
                    conversationId: 'conv-ab',
                    senderId: 'alice-sub',
                    receiverId: 'bob-sub',
                    type: 'text',
                    text: 'Message from 2018',
                    read: true,
                    createdAt: new Date('2018-01-01T00:00:00.000Z'),
                    updatedAt: new Date('2018-01-01T00:00:00.000Z')
                },
                {
                    _id: 'msg-bob-to-alice',
                    conversationId: 'conv-ab',
                    senderId: 'bob-sub',
                    receiverId: 'alice-sub',
                    type: 'text',
                    text: 'Hi Alice from Bob',
                    read: false,
                    createdAt: new Date('2026-12-05T10:10:00.000Z'),
                    updatedAt: new Date('2026-12-05T10:10:00.000Z')
                },
                {
                    _id: 'msg-alice-pdf',
                    conversationId: 'conv-ab',
                    senderId: 'alice-sub',
                    receiverId: 'bob-sub',
                    type: 'file',
                    text: 'PDF caption',
                    read: false,
                    attachment: {
                        fileId: String(fileId1),
                        url: `http://127.0.0.1/file/${fileId1}`,
                        filename: 'exclusive.pdf',
                        mimeType: 'application/pdf',
                        size: 18
                    },
                    createdAt: new Date('2026-12-05T10:30:00.000Z'),
                    updatedAt: new Date('2026-12-05T10:30:00.000Z')
                },
                {
                    _id: 'msg-shared-ab',
                    conversationId: 'conv-ab',
                    senderId: 'alice-sub',
                    receiverId: 'bob-sub',
                    type: 'file',
                    text: '',
                    read: true,
                    attachment: {
                        fileId: String(sharedFileId),
                        url: `http://127.0.0.1/file/${sharedFileId}`,
                        filename: 'shared.png',
                        mimeType: 'image/png',
                        size: 16
                    },
                    createdAt: new Date('2026-12-05T10:05:00.000Z'),
                    updatedAt: new Date('2026-12-05T10:05:00.000Z')
                },
                {
                    _id: 'msg-shared-ac',
                    conversationId: 'conv-ac',
                    senderId: 'alice-sub',
                    receiverId: 'charlie-sub',
                    type: 'file',
                    text: '',
                    read: true,
                    attachment: {
                        fileId: String(sharedFileId),
                        url: `http://127.0.0.1/file/${sharedFileId}`,
                        filename: 'shared.png',
                        mimeType: 'image/png',
                        size: 16
                    },
                    createdAt: new Date('2026-12-05T10:20:00.000Z'),
                    updatedAt: new Date('2026-12-05T10:20:00.000Z')
                }
            ]
        });

        const app = mountApp();
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('adds schema fields to Mongoose Message model cleanly while keeping legacy docs compatible', () => {
        const legacyDoc = Message.hydrate({
            _id: '507f1f77bcf86cd799439011',
            conversationId: 'conv-1',
            senderId: 'u1',
            receiverId: 'u2',
            type: 'text',
            text: 'Legacy message'
        });
        const obj = legacyDoc.toObject();
        assert.deepEqual(obj.deletedFor, []);
        assert.equal(obj.isDeletedForEveryone, false);
        assert.equal(obj.deletedAt, null);
        assert.equal(obj.deletedBy, null);
        assert.equal(obj.text, 'Legacy message');
    });

    it('supports Delete for me on sent & received messages, isolates views, preserves sidebar after refresh, and revokes attachment only for caller', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const bobToken = signUserJwt('bob-sub');

        // 1. Alice deletes her SENT attachment message (msg-alice-pdf) for herself, even supplying spoofed body userId
        const delSentRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-alice-pdf/delete-for-me',
            token: aliceToken,
            body: { userId: 'bob-sub', senderId: 'bob-sub' }
        });
        assert.equal(delSentRes.statusCode, 200);
        assert.deepEqual(delSentRes.json.deletedFor, ['alice-sub']);
        assert.equal(delSentRes.json.text, '');
        assert.equal(delSentRes.json.attachment, undefined);
        assert.equal(delSentRes.json._id, 'msg-alice-pdf');
        assert.equal(new Date(delSentRes.json.createdAt).toISOString(), '2026-12-05T10:30:00.000Z');

        // Socket notification ONLY goes to alice-sub without leaking text or attachment URLs
        assert.equal(emittedEvents.length, 1);
        assert.deepEqual(emittedEvents[0].targetSubs, ['alice-sub']);
        assert.equal(emittedEvents[0].event, 'messageDeleted');
        assert.equal(emittedEvents[0].payload.mode, 'deleteForMe');
        assert.equal('text' in emittedEvents[0].payload, false);
        assert.equal('attachment' in emittedEvents[0].payload, false);

        // 2. Repeated Delete for me is idempotent and does not emit duplicate event
        const repeatRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-alice-pdf/delete-for-me',
            token: aliceToken
        });
        assert.equal(repeatRes.statusCode, 200);
        assert.equal(emittedEvents.length, 1);

        // 3. Alice loses file access for msg-alice-pdf, while Bob keeps file access & GridFS file remains
        const aliceFileRes = await httpJsonRequest(port, {
            path: '/file/650f1f77bcf86cd799439101',
            token: aliceToken
        });
        assert.equal(aliceFileRes.statusCode, 403);

        const bobFileRes = await httpJsonRequest(port, {
            path: '/file/650f1f77bcf86cd799439101',
            token: bobToken
        });
        assert.equal(bobFileRes.statusCode, 200);
        assert.equal(bobFileRes.rawBuffer.toString('utf8'), '%PDF-1.4 exclusive');
        assert.equal(bucket.files.length, 2);

        // 4. Alice ALSO deletes RECEIVED message (msg-bob-to-alice) for herself
        const delRecvRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-bob-to-alice/delete-for-me',
            token: aliceToken
        });
        assert.equal(delRecvRes.statusCode, 200);
        assert.deepEqual(delRecvRes.json.deletedFor, ['alice-sub']);

        // 5. Retrieval & refresh persistence check:
        // Alice sees tombstones for msg-bob-to-alice and msg-alice-pdf; Bob STILL sees originals!
        const aliceMsgsRes = await httpJsonRequest(port, {
            path: '/message/get/conv-ab',
            token: aliceToken
        });
        assert.equal(aliceMsgsRes.statusCode, 200);
        const aliceById = new Map(aliceMsgsRes.json.map((m) => [m._id, m]));
        assert.equal(aliceById.get('msg-alice-pdf').text, '');
        assert.equal(aliceById.get('msg-bob-to-alice').text, '');
        assert.equal(aliceById.get('msg-shared-ab').attachment.filename, 'shared.png');

        const bobMsgsRes = await httpJsonRequest(port, {
            path: '/message/get/conv-ab',
            token: bobToken
        });
        assert.equal(bobMsgsRes.statusCode, 200);
        const bobById = new Map(bobMsgsRes.json.map((m) => [m._id, m]));
        assert.equal(bobById.get('msg-alice-pdf').text, 'PDF caption');
        assert.equal(bobById.get('msg-alice-pdf').attachment.filename, 'exclusive.pdf');
        assert.equal(bobById.get('msg-bob-to-alice').text, 'Hi Alice from Bob');

        // 6. Sidebar after refresh recalculates Alice's preview to newest visible message (msg-shared-ab),
        // preserves original activity updatedAt, and leaves Bob seeing msg-alice-pdf!
        const aliceConvRes = await httpJsonRequest(port, {
            path: '/conversations/alice-sub',
            token: aliceToken
        });
        assert.equal(aliceConvRes.statusCode, 200);
        const abAliceSummary = aliceConvRes.json.find((s) => s.conversation._id === 'conv-ab');
        assert.equal(abAliceSummary.lastMessage._id, 'msg-shared-ab');
        assert.equal(new Date(abAliceSummary.updatedAt).toISOString(), '2026-12-05T10:30:00.000Z');
        assert.equal(abAliceSummary.unreadCount, 0);

        const bobConvRes = await httpJsonRequest(port, {
            path: '/conversations/bob-sub',
            token: bobToken
        });
        assert.equal(bobConvRes.statusCode, 200);
        const abBobSummary = bobConvRes.json.find((s) => s.conversation._id === 'conv-ab');
        assert.equal(abBobSummary.lastMessage._id, 'msg-alice-pdf');
        assert.equal(abBobSummary.lastMessage.attachment.filename, 'exclusive.pdf');
    });

    it('allows Delete for everyone regardless of age, strips content, preserves timestamps, cleans unreferenced GridFS, preserves shared GridFS, and broadcasts safely', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const bobToken = signUserJwt('bob-sub');
        const charlieToken = signUserJwt('charlie-sub');

        // 1. Delete 2018 message for everyone (zero time limit)
        const delOldRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-old-alice/delete-for-everyone',
            token: aliceToken
        });
        assert.equal(delOldRes.statusCode, 200);
        assert.equal(delOldRes.json._id, 'msg-old-alice');
        assert.equal(delOldRes.json.isDeletedForEveryone, true);
        assert.equal(delOldRes.json.deletedBy, 'alice-sub');
        assert.equal(delOldRes.json.text, '');
        assert.equal(new Date(delOldRes.json.createdAt).toISOString(), '2018-01-01T00:00:00.000Z');
        // Physically retained in DB
        assert.equal(models.messageDocs.some((m) => m._id === 'msg-old-alice'), true);

        // Broadcast reaches both participants cleanly with safe metadata only
        assert.equal(emittedEvents.length, 1);
        assert.deepEqual(emittedEvents[0].targetSubs.sort(), ['alice-sub', 'bob-sub']);
        assert.equal(emittedEvents[0].event, 'messageDeleted');
        assert.equal(emittedEvents[0].payload.mode, 'deleteForEveryone');
        assert.equal(emittedEvents[0].payload.isDeletedForEveryone, true);
        assert.equal('text' in emittedEvents[0].payload, false);

        // 2. Repeated Delete for everyone is idempotent
        const repeatDel = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-old-alice/delete-for-everyone',
            token: aliceToken
        });
        assert.equal(repeatDel.statusCode, 200);
        assert.equal(emittedEvents.length, 1);

        // 3. Delete shared attachment message (msg-shared-ab) for everyone:
        // GridFS sharedFileId MUST remain because conv-ac (msg-shared-ac) still references it!
        const delSharedAbRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-shared-ab/delete-for-everyone',
            token: aliceToken
        });
        assert.equal(delSharedAbRes.statusCode, 200);
        assert.ok(bucket.files.some((f) => String(f._id) === '650f1f77bcf86cd799439202'));
        // Bob (conv-ab only) loses access to sharedFileId; Charlie (conv-ac) retains access!
        const bobSharedRes = await httpJsonRequest(port, { path: '/file/650f1f77bcf86cd799439202', token: bobToken });
        assert.equal(bobSharedRes.statusCode, 403);
        const charlieSharedRes = await httpJsonRequest(port, { path: '/file/650f1f77bcf86cd799439202', token: charlieToken });
        assert.equal(charlieSharedRes.statusCode, 200);

        // 4. Delete exclusive attachment (msg-alice-pdf) for everyone -> GridFS file IS physically removed and access revoked
        const delExclusiveRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-alice-pdf/delete-for-everyone',
            token: aliceToken
        });
        assert.equal(delExclusiveRes.statusCode, 200);
        assert.equal(delExclusiveRes.json.attachment, undefined);
        assert.equal(bucket.files.some((f) => String(f._id) === '650f1f77bcf86cd799439101'), false);

        const bobAfterDelRes = await httpJsonRequest(port, { path: '/file/650f1f77bcf86cd799439101', token: bobToken });
        assert.equal(bobAfterDelRes.statusCode, 404);

        // Unread count for Bob no longer counts msg-alice-pdf
        const bobConvRes = await httpJsonRequest(port, {
            path: '/conversations/bob-sub',
            token: bobToken
        });
        const abBobSummary = bobConvRes.json.find((s) => s.conversation._id === 'conv-ab');
        assert.equal(abBobSummary.lastMessage.isDeletedForEveryone, true);
        assert.equal(abBobSummary.lastMessage.text, '');
        assert.equal(abBobSummary.unreadCount, 0);
    });

    it('rejects unauthenticated requests, non-sender Delete for everyone, non-participants, and incognito IDs', async () => {
        const aliceToken = signUserJwt('alice-sub');
        const bobToken = signUserJwt('bob-sub');
        const charlieToken = signUserJwt('charlie-sub');

        // Unauthenticated requests
        assert.equal((await httpJsonRequest(port, { method: 'PATCH', path: '/message/msg-old-alice/delete-for-me' })).statusCode, 401);
        assert.equal((await httpJsonRequest(port, { method: 'PATCH', path: '/message/msg-old-alice/delete-for-everyone' })).statusCode, 401);
        assert.equal((await httpJsonRequest(port, { path: '/file/650f1f77bcf86cd799439101' })).statusCode, 401);
        assert.equal((await httpJsonRequest(port, { path: '/message/get/conv-ab' })).statusCode, 401);
        assert.equal((await httpJsonRequest(port, { path: '/conversations/alice-sub' })).statusCode, 401);

        // Non-sender (Bob) cannot Delete Alice's message for everyone
        const nonSenderRes = await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-old-alice/delete-for-everyone',
            token: bobToken
        });
        assert.equal(nonSenderRes.statusCode, 403);

        // Non-participant (Charlie) cannot delete conv-ab message, read conv-ab messages, download conv-ab file, or read Alice's sidebar
        assert.equal((await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-old-alice/delete-for-me',
            token: charlieToken
        })).statusCode, 403);
        assert.equal((await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/msg-old-alice/delete-for-everyone',
            token: charlieToken
        })).statusCode, 403);
        assert.equal((await httpJsonRequest(port, { path: '/message/get/conv-ab', token: charlieToken })).statusCode, 403);
        assert.equal((await httpJsonRequest(port, { path: '/file/650f1f77bcf86cd799439101', token: charlieToken })).statusCode, 403);
        assert.equal((await httpJsonRequest(port, { path: '/conversations/alice-sub', token: charlieToken })).statusCode, 403);

        // Incognito local-* messages and unknown IDs are rejected
        assert.equal((await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/local-123456/delete-for-me',
            token: aliceToken
        })).statusCode, 400);
        assert.equal((await httpJsonRequest(port, {
            method: 'PATCH',
            path: '/message/does-not-exist/delete-for-everyone',
            token: aliceToken
        })).statusCode, 404);
    });

    it('delivers Socket.IO deletion events only to non-expired authenticated sockets and blocks expired active sockets', () => {
        const receivedByAliceActive = [];
        const receivedByBobActive = [];
        const receivedByAliceExpired = [];
        let disconnectedExpired = false;

        const mockIo = {
            sockets: {
                sockets: new Map([
                    ['s-alice-1', {
                        user: { sub: 'alice-sub' },
                        data: { user: { sub: 'alice-sub' }, authExpiresAt: Date.now() + 60_000 },
                        emit: (evt, data) => receivedByAliceActive.push({ evt, data }),
                        disconnect: () => {}
                    }],
                    ['s-alice-expired', {
                        user: { sub: 'alice-sub' },
                        data: { user: { sub: 'alice-sub' }, authExpiresAt: Date.now() - 1000 },
                        emit: (evt, data) => receivedByAliceExpired.push({ evt, data }),
                        disconnect: () => { disconnectedExpired = true; }
                    }],
                    ['s-bob-1', {
                        user: { sub: 'bob-sub' },
                        data: { user: { sub: 'bob-sub' }, authExpiresAt: Date.now() + 60_000 },
                        emit: (evt, data) => receivedByBobActive.push({ evt, data }),
                        disconnect: () => {}
                    }]
                ])
            }
        };

        const payload = { _id: 'm1', mode: 'deleteForEveryone', isDeletedForEveryone: true };
        const delivered = emitToAuthenticatedUsers(['alice-sub', 'bob-sub'], 'messageDeleted', payload, {
            ioInstance: mockIo
        });

        assert.equal(delivered, 2);
        assert.deepEqual(receivedByAliceActive, [{ evt: 'messageDeleted', data: payload }]);
        assert.deepEqual(receivedByBobActive, [{ evt: 'messageDeleted', data: payload }]);
        assert.equal(disconnectedExpired, true);
        assert.equal(receivedByAliceExpired[0].evt, 'authExpired');
        assert.equal(receivedByAliceExpired.some((item) => item.evt === 'messageDeleted'), false);
    });

    it('prevents an already-connected socket whose JWT later expires from processing incoming socket events on the real server', async () => {
        const origEnv = { ...process.env };
        process.env.NODE_ENV = 'development';
        process.env.JWT_SECRET = TEST_JWT_SECRET;
        process.env.GOOGLE_CLIENT_ID = TEST_GOOGLE_CLIENT_ID;
        process.env.ALLOWED_ORIGINS = 'http://localhost:3000';
        process.env.SERVER_URL = 'http://localhost:8000';

        // Load real Socket.IO server with auth middleware + socket.use expiry guard
        const uploadModulePath = require.resolve('../middleware/upload');
        require.cache[uploadModulePath] = {
            id: uploadModulePath,
            filename: uploadModulePath,
            loaded: true,
            exports: { single: () => (_req, _res, next) => next() }
        };
        const { io, server: socketServer, applySecurityConfig } = require('../index');
        applySecurityConfig();

        const sockPort = await new Promise((resolve) => {
            socketServer.listen(0, '127.0.0.1', () => resolve(socketServer.address().port));
        });

        try {
            const shortLivedToken = signUserJwt('expiring-alice', { expiresIn: '5s' });

            const openRes = await httpJsonRequest(sockPort, {
                path: '/socket.io/?EIO=4&transport=polling'
            });
            const sid = JSON.parse(openRes.text.slice(openRes.text.indexOf('{'))).sid;

            await new Promise((resolve, reject) => {
                const body = `40${JSON.stringify({ token: shortLivedToken })}`;
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: sockPort,
                    path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
                    method: 'POST',
                    headers: { Origin: 'http://localhost:3000', 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) }
                }, (res) => {
                    res.resume();
                    res.on('end', () => resolve(res.statusCode));
                });
                req.on('error', reject);
                req.write(body);
                req.end();
            });

            // Wait briefly for connect packet processing, verify socket is registered in io
            let targetSocket = null;
            for (let attempt = 0; attempt < 20; attempt += 1) {
                const connectedSockets = [...io.sockets.sockets.values()];
                targetSocket = connectedSockets.find((s) => s.user?.sub === 'expiring-alice') || null;
                if (targetSocket) break;
                await new Promise((r) => setTimeout(r, 25));
            }
            assert.ok(targetSocket, 'Expected expiring-alice socket to connect initially');

            // Fast-forward token expiry check on active socket and send an incoming event
            targetSocket.data.authExpiresAt = Date.now() - 500;
            const disconnectPromise = new Promise((resolve) => targetSocket.once('disconnect', resolve));

            await new Promise((resolve, reject) => {
                const body = `42${JSON.stringify(['addUser', { name: 'ShouldNotProcess' }])}`;
                const req = http.request({
                    hostname: '127.0.0.1',
                    port: sockPort,
                    path: `/socket.io/?EIO=4&transport=polling&sid=${encodeURIComponent(sid)}`,
                    method: 'POST',
                    headers: { Origin: 'http://localhost:3000', 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) }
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
            await new Promise((resolve) => socketServer.close(resolve));
            Object.assign(process.env, origEnv);
        }
    });
});
