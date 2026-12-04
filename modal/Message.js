const mongoose = require('mongoose');

const AttachmentSchema = new mongoose.Schema({
    fileId: {
        type: String
    },
    url: {
        type: String
    },
    filename: {
        type: String
    },
    mimeType: {
        type: String
    },
    size: {
        type: Number
    }
}, { _id: false });

const MessageSchema = new mongoose.Schema({
    conversationId: {
        type: String
    },
    senderId: {
        type: String
    },
    receiverId: {
        type: String
    },
    text: {
        type: String
    },
    type: {
        type: String
    },
    attachment: {
        type: AttachmentSchema,
        default: undefined
    },
    read: {
        type: Boolean,
        default: false
    }
},
    {
        timestamps: true
    });

const message = mongoose.model('Message', MessageSchema);

module.exports = message;
