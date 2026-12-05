const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { Readable, Writable } = require('node:stream');
const express = require('express');
const mongoose = require('mongoose');

const { uploadSingleFile } = require('../middleware/upload');
const { createFileController, GRIDFS_BUCKET_NAME } = require('../controller/image-controller');
const { messageReferencesFile } = require('../utils/message-utils');
const Message = require('../modal/Message');

const createInMemoryBucket = (bucketName) => {
    let files = [];

    return {
        bucketName,
        get files() {
            return files;
        },
        openUploadStream(filename, options = {}) {
            const chunks = [];
            const id = new mongoose.Types.ObjectId();
            const stream = new Writable({
                write(chunk, _encoding, callback) {
                    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
                    callback();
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
        find(query = {}) {
            const matches = files.filter((file) => {
                if (query._id) {
                    return String(file._id) === String(query._id);
                }
                if (query.filename) {
                    return file.filename === query.filename;
                }
                return true;
            });
            return {
                toArray: async () => matches
            };
        },
        openDownloadStream(id) {
            const found = files.find((file) => String(file._id) === String(id));
            if (!found) {
                const errStream = new Readable({
                    read() {
                        this.destroy(new Error('File not found in bucket'));
                    }
                });
                return errStream;
            }
            return Readable.from(found.buffer);
        },
        async delete(id) {
            files = files.filter((file) => String(file._id) !== String(id));
        }
    };
};

const createMultipartBody = ({ boundary, fieldName = 'file', filename, mimeType, buffer }) => {
    const header = Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`,
        'utf8'
    );
    const footer = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    return Buffer.concat([header, buffer, footer]);
};

const httpRequest = (port, { method = 'GET', path = '/', headers = {}, body = null } = {}) =>
    new Promise((resolve, reject) => {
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
                resolve({
                    statusCode: res.statusCode,
                    headers: res.headers,
                    body: Buffer.concat(chunks)
                });
            });
        });
        req.on('error', reject);
        if (body) req.write(body);
        req.end();
    });

const SAMPLE_PDF = Buffer.from(
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n',
    'utf8'
);
const SAMPLE_PNG = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('PNG_DATA')
]);
const SAMPLE_JPEG = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.from('JPEG_DATA')
]);

describe('File sharing backend upload, storage, and download lifecycle', () => {
    let primaryBucket;
    let legacyBucket;
    let messageDocs;
    let server;
    let port;

    beforeEach(async () => {
        primaryBucket = createInMemoryBucket(GRIDFS_BUCKET_NAME);
        legacyBucket = createInMemoryBucket('fs');
        messageDocs = [];

        const mockMessageModel = {
            async find(query = {}) {
                const ids = [];
                for (const clause of (query.$or || [])) {
                    if (clause['attachment.fileId']) ids.push(clause['attachment.fileId']);
                }
                return messageDocs.filter((msg) => (
                    query.isDeletedForEveryone?.$ne === true
                        ? !msg.isDeletedForEveryone && (ids.length === 0 || messageReferencesFile(msg, ids))
                        : (ids.length === 0 || messageReferencesFile(msg, ids))
                ));
            }
        };

        const { uploadImage, getImage } = createFileController({
            getBuckets: () => ({ primaryBucket, legacyBucket }),
            getServerUrl: () => `http://127.0.0.1:${port}`,
            messageModel: mockMessageModel
        });

        const app = express();
        app.post('/file/upload', uploadSingleFile, uploadImage);
        app.get('/file/:filename', (req, _res, next) => {
            req.user = { sub: 'alice-sub' };
            next();
        }, getImage);

        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        port = server.address().port;
    });

    afterEach(async () => {
        await new Promise((resolve) => server.close(resolve));
    });

    it('uploads a PDF into the primary photos bucket preserving original filename, MIME type, size, and exact binary on download', async () => {
        const boundary = '----TestBoundaryPDF123';
        const body = createMultipartBody({
            boundary,
            filename: 'InfosysIDcard.pdf',
            mimeType: 'application/pdf',
            buffer: SAMPLE_PDF
        });

        const uploadRes = await httpRequest(port, {
            method: 'POST',
            path: '/file/upload',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': body.length
            },
            body
        });

        assert.equal(uploadRes.statusCode, 200);
        const uploaded = JSON.parse(uploadRes.body.toString('utf8'));
        assert.equal(uploaded.filename, 'InfosysIDcard.pdf');
        assert.equal(uploaded.mimeType, 'application/pdf');
        assert.equal(uploaded.size, SAMPLE_PDF.length);
        assert.match(uploaded.url, /\/file\/[a-f0-9]{24}$/);

        // Stored in same primary bucket ('photos') with metadata
        assert.equal(primaryBucket.files.length, 1);
        assert.equal(legacyBucket.files.length, 0);
        assert.equal(primaryBucket.files[0].contentType, 'application/pdf');
        assert.equal(primaryBucket.files[0].metadata.originalName, 'InfosysIDcard.pdf');

        // Register referencing message in conversation and download from returned URL/identifier
        messageDocs.push({
            _id: 'msg-pdf-1',
            senderId: 'alice-sub',
            receiverId: 'bob-sub',
            type: 'file',
            attachment: uploaded
        });

        const downloadRes = await httpRequest(port, {
            method: 'GET',
            path: `/file/${uploaded.fileId}`
        });

        assert.equal(downloadRes.statusCode, 200);
        assert.equal(downloadRes.headers['content-type'], 'application/pdf');
        assert.match(downloadRes.headers['content-disposition'], /filename="InfosysIDcard\.pdf"/);
        assert.match(downloadRes.headers['access-control-expose-headers'] || '', /Content-Disposition/i);
        assert.equal(Buffer.compare(downloadRes.body, SAMPLE_PDF), 0);
    });

    it('preserves spaces and Unicode characters in Content-Disposition during PDF download', async () => {
        const boundary = '----TestBoundaryUnicode';
        const unicodeName = 'Resume Vishwas — 2026.pdf';
        const body = createMultipartBody({
            boundary,
            filename: unicodeName,
            mimeType: 'application/pdf',
            buffer: SAMPLE_PDF
        });

        const uploadRes = await httpRequest(port, {
            method: 'POST',
            path: '/file/upload',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary}`,
                'Content-Length': body.length
            },
            body
        });
        assert.equal(uploadRes.statusCode, 200);
        const uploaded = JSON.parse(uploadRes.body.toString('utf8'));
        messageDocs.push({
            _id: 'msg-unicode-1',
            senderId: 'alice-sub',
            receiverId: 'bob-sub',
            type: 'file',
            attachment: uploaded
        });

        const downloadRes = await httpRequest(port, {
            method: 'GET',
            path: `/file/${uploaded.fileId}`
        });
        assert.equal(downloadRes.statusCode, 200);
        assert.equal(downloadRes.headers['content-type'], 'application/pdf');
        assert.ok(
            downloadRes.headers['content-disposition'].includes(`filename*=UTF-8''${encodeURIComponent(unicodeName)}`),
            `Expected RFC 5987 UTF-8 filename in ${downloadRes.headers['content-disposition']}`
        );
        assert.equal(Buffer.compare(downloadRes.body, SAMPLE_PDF), 0);
    });

    it('uploads and downloads JPEG and PNG files with proper Content-Type and filenames', async () => {
        for (const fixture of [
            { name: 'avatar.png', mimeType: 'image/png', expectedMime: 'image/png', buf: SAMPLE_PNG },
            { name: 'photo.jpeg', mimeType: 'image/jpeg', expectedMime: 'image/jpeg', buf: SAMPLE_JPEG }
        ]) {
            const boundary = `----TestBoundary-${fixture.name}`;
            const body = createMultipartBody({
                boundary,
                filename: fixture.name,
                mimeType: fixture.mimeType,
                buffer: fixture.buf
            });

            const uploadRes = await httpRequest(port, {
                method: 'POST',
                path: '/file/upload',
                headers: {
                    'Content-Type': `multipart/form-data; boundary=${boundary}`,
                    'Content-Length': body.length
                },
                body
            });
            assert.equal(uploadRes.statusCode, 200);
            const uploaded = JSON.parse(uploadRes.body.toString('utf8'));
            assert.equal(uploaded.filename, fixture.name);
            assert.equal(uploaded.mimeType, fixture.expectedMime);
            messageDocs.push({
                _id: `msg-${fixture.name}`,
                senderId: 'alice-sub',
                receiverId: 'bob-sub',
                type: 'file',
                attachment: uploaded
            });

            const downloadRes = await httpRequest(port, {
                method: 'GET',
                path: `/file/${uploaded.fileId}`
            });
            assert.equal(downloadRes.statusCode, 200);
            assert.equal(downloadRes.headers['content-type'], fixture.expectedMime);
            assert.match(downloadRes.headers['content-disposition'], new RegExp(`filename="${fixture.name}"`));
            assert.equal(Buffer.compare(downloadRes.body, fixture.buf), 0);
        }
    });

    it('rejects unsupported file types, mismatched extensions, and spoofed PDF magic bytes', async () => {
        const boundary1 = '----TestBoundaryTxt';
        const txtBody = createMultipartBody({
            boundary: boundary1,
            filename: 'notes.txt',
            mimeType: 'text/plain',
            buffer: Buffer.from('plain text', 'utf8')
        });
        const txtRes = await httpRequest(port, {
            method: 'POST',
            path: '/file/upload',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary1}`,
                'Content-Length': txtBody.length
            },
            body: txtBody
        });
        assert.equal(txtRes.statusCode, 400);

        const boundary2 = '----TestBoundarySpoofPdf';
        const spoofBody = createMultipartBody({
            boundary: boundary2,
            filename: 'fake.pdf',
            mimeType: 'application/pdf',
            buffer: Buffer.from('NOT_A_REAL_PDF_SCRIPT', 'utf8')
        });
        const spoofRes = await httpRequest(port, {
            method: 'POST',
            path: '/file/upload',
            headers: {
                'Content-Type': `multipart/form-data; boundary=${boundary2}`,
                'Content-Length': spoofBody.length
            },
            body: spoofBody
        });
        assert.equal(spoofRes.statusCode, 400);
        assert.equal(primaryBucket.files.length, 0);
    });

    it('returns 400/404 cleanly for invalid or unknown file identifiers', async () => {
        const invalidRes = await httpRequest(port, {
            method: 'GET',
            path: '/file/..invalid-id'
        });
        assert.equal(invalidRes.statusCode, 400);

        const missingRes = await httpRequest(port, {
            method: 'GET',
            path: '/file/507f1f77bcf86cd799439011'
        });
        assert.equal(missingRes.statusCode, 404);
    });

    it('retrieves legacy files stored in legacy fs bucket or photos bucket without metadata', async () => {
        const legacyStream = legacyBucket.openUploadStream('1700000000000-blog-legacy-badge.png', {
            contentType: 'image/png'
        });
        legacyStream.end(SAMPLE_PNG);
        await new Promise((resolve) => legacyStream.once('finish', resolve));
        messageDocs.push({
            _id: 'msg-legacy-1',
            senderId: 'alice-sub',
            receiverId: 'bob-sub',
            type: 'file',
            text: 'http://127.0.0.1/file/1700000000000-blog-legacy-badge.png'
        });

        const res = await httpRequest(port, {
            method: 'GET',
            path: '/file/1700000000000-blog-legacy-badge.png'
        });

        assert.equal(res.statusCode, 200);
        assert.equal(res.headers['content-type'], 'image/png');
        assert.match(res.headers['content-disposition'], /filename="legacy-badge\.png"/);
        assert.equal(Buffer.compare(res.body, SAMPLE_PNG), 0);
    });

    it('persists optional attachment metadata in Message schema alongside backward-compatible text messages', () => {
        const doc = new Message({
            conversationId: 'conv-1',
            senderId: 'user-1',
            receiverId: 'user-2',
            type: 'file',
            text: '',
            attachment: {
                fileId: '507f1f77bcf86cd799439011',
                url: 'http://localhost:8000/file/507f1f77bcf86cd799439011',
                filename: 'InfosysIDcard.pdf',
                mimeType: 'application/pdf',
                size: SAMPLE_PDF.length
            }
        });

        const serialized = doc.toObject();
        assert.equal(serialized.type, 'file');
        assert.equal(serialized.attachment.filename, 'InfosysIDcard.pdf');
        assert.equal(serialized.attachment.mimeType, 'application/pdf');
        assert.equal(serialized.attachment.size, SAMPLE_PDF.length);
    });
});
