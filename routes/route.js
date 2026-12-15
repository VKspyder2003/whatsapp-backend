const express = require('express')
const { googleLogin, refreshSession, logout } = require('../controller/auth-controller.js');
const { requireAuth, requireAuthCsrf } = require('../middleware/auth.js');
const { addUser, getUser, updateUserStatus } = require('../controller/user-controller.js')
const { newConversation, getConversation, getUserConversations, clearConversation } = require('../controller/conversation-controller.js');
const {
    newMessage,
    getMessage,
    markMessagesRead,
    deleteMessageForMe,
    deleteMessageForEveryone
} = require('../controller/message-controller.js');

const { uploadImage, getImage } = require('../controller/image-controller.js');

const upload = require('../middleware/upload.js');
const uploadFileMiddleware = upload.uploadSingleFile || upload.single('file');

const route = express.Router()

route.get('/health', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({
        status: 'ok',
        timestamp: new Date().toISOString()
    });
});

route.post('/auth/google', googleLogin);
route.post('/auth/refresh', requireAuthCsrf, refreshSession);
route.post('/auth/logout', requireAuthCsrf, logout);

route.post('/add', addUser);
route.get('/users', getUser);
route.patch('/user/status', updateUserStatus);

route.post('/conversation/add', newConversation);
route.post('/conversation/get', getConversation);
route.get('/conversations/:userId', requireAuth, getUserConversations);

route.post('/message/add', newMessage);
route.get('/message/get/:id', requireAuth, getMessage);
route.patch('/message/read', markMessagesRead);
route.patch('/message/:messageId/delete-for-me', requireAuth, deleteMessageForMe);
route.patch('/message/:messageId/delete-for-everyone', requireAuth, deleteMessageForEveryone);

route.post('/file/upload', uploadFileMiddleware, uploadImage);
route.get('/file/:filename', requireAuth, getImage);

route.post('/conversation/clear/:id', requireAuth, clearConversation);

module.exports = route
