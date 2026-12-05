# WhatsApp Backend Server

A real-time chat backend application built with Express.js, MongoDB, and Socket.io. Supports messaging, file sharing, per-user chat clearing, message deletion, and persistent authenticated sessions.

## Features

- **Google Authentication & Sessions**: Verifies Google ID tokens on the server, issues short-lived (30m) Bearer access JWTs, and maintains persistent sessions with rotating `HttpOnly` refresh cookies
- **Real-time Messaging**: Instant message delivery using WebSocket (Socket.io) with authenticated handshakes and token expiry checks
- **Conversations & Unread Counts**: Direct conversations between users with sorted sidebar previews and per-user unread counts
- **Message Deletion**: Supports both "Delete for me" and "Delete for everyone" (with GridFS cleanup when attachments are no longer referenced)
- **Clear Chat (Per-User)**: Clears chat history only for the requesting user without deleting shared messages or affecting the other participant
- **File & Image Sharing**: Upload and retrieve PDFs, PNGs, and JPEGs with GridFS storage, magic-byte validation, and participant access checks
- **Incognito Mode**: Toggle temporary private conversations between participants without saving messages to MongoDB
- **User Presence**: Track online/offline user status

## Tech Stack

- **Runtime**: Node.js
- **Framework**: Express.js
- **Database**: MongoDB / Mongoose (Atlas)
- **Real-time Communication**: Socket.io
- **File Storage**: GridFS (MongoDB)
- **Authentication**: `google-auth-library`, `jsonwebtoken` (HS256), rotating refresh sessions
- **File Upload**: Multer (memory storage + content validation)

## Project Structure

```text
├── index.js                         # Main Express HTTP & Socket.io server
├── package.json                     # Dependencies and scripts
├── config/
│   └── auth.js                      # Auth, CORS, proxy, and refresh-cookie config
├── routes/
│   └── route.js                     # API endpoints
├── controller/
│   ├── auth-controller.js           # Google login, refresh rotation, and logout
│   ├── user-controller.js           # User lookup and status updates
│   ├── conversation-controller.js   # Conversations, sidebar summaries, per-user clear chat
│   ├── message-controller.js        # Messaging, read receipts, and message deletion
│   └── image-controller.js          # GridFS file upload, authorized download, cleanup
├── middleware/
│   ├── auth.js                      # Bearer JWT, Socket.io auth, and CSRF/Origin checks
│   └── upload.js                    # Multer file upload rules
├── modal/
│   ├── User.js                      # User schema
│   ├── Conversation.js              # Conversation schema
│   ├── ConversationUserState.js     # Per-user clear-chat state schema
│   ├── Message.js                   # Message and attachment metadata schema
│   └── RefreshSession.js            # Hashed rotating refresh-session schema
├── database/
│   └── db.js                        # MongoDB connection
├── utils/
│   ├── file-validation.js           # MIME, extension, filename, and magic-byte checks
│   ├── message-utils.js             # Message sanitization and deletion helpers
│   └── socket-emitter.js            # Authenticated Socket.io event delivery
└── tests/                           # Node test runner suites
```

## Installation & Setup

### Prerequisites
- Node.js (v18+)
- MongoDB Atlas account
- Google OAuth 2.0 Web Client ID

### 1. Install Dependencies

```bash
npm install
```

### 2. Environment Variables

Create a `.env` file in the root directory:

```env
# MongoDB Configuration
DB_USERNAME=your_mongo_username
DB_PASSWORD=your_mongo_password
DB_CLUSTER=your_cluster_name

# OR use direct URI (takes priority)
MONGODB_URI=mongodb+srv://username:password@cluster.mongodb.net/database

# DNS Servers (optional)
DNS_SERVERS=8.8.8.8,8.8.4.4

# Authentication & Security
JWT_SECRET=replace_with_at_least_32_characters_secret
GOOGLE_CLIENT_ID=your_google_client_id.apps.googleusercontent.com
ALLOWED_ORIGINS=http://localhost:3000
SERVER_URL=http://localhost:8000

# Optional Refresh Session Lifetimes (defaults shown)
REFRESH_SESSION_TTL_DAYS=30
REFRESH_SESSION_INACTIVITY_DAYS=14

# Server Port
PORT=8000
```

### 3. Run Server

**Development** (with auto-reload):
```bash
npm start
```

**Production**:
```bash
node index.js
```

### 4. Run Tests

```bash
npm test
```

## API Endpoints

### Authentication
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/auth/google` | Verify Google ID token, set refresh cookie, return 30m access JWT & user |
| POST | `/auth/refresh` | Validate & rotate `HttpOnly` refresh cookie (CSRF/Origin protected), issue new 30m JWT |
| POST | `/auth/logout` | Revoke refresh session family and clear refresh cookie |

### User Management
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/add` | Legacy user create/update endpoint |
| GET | `/users` | Get all users |
| PATCH | `/user/status` | Update user profile status (`about`) |

### Conversations
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/conversation/add` | Create conversation if one does not already exist |
| POST | `/conversation/get` | Get conversation between two users |
| GET | `/conversations/:userId` | Get caller's visible conversations, latest previews, and unread counts (`requireAuth`) |
| POST | `/conversation/clear/:id` | Clear conversation history only for the authenticated caller (`requireAuth`) |

### Messages
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/message/add` | Send new message (or pass through incognito payload) |
| GET | `/message/get/:id` | Get messages visible to the caller after any `clearedAt` cutoff (`requireAuth`) |
| PATCH | `/message/read` | Mark messages as read |
| PATCH | `/message/:messageId/delete-for-me` | Hide message only for the caller (`requireAuth`) |
| PATCH | `/message/:messageId/delete-for-everyone` | Globally tombstone message for the original sender (`requireAuth`) |

### File Management
| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/file/upload` | Upload PDF, PNG, or JPEG file to GridFS |
| GET | `/file/:filename` | Download authorized attachment (`requireAuth`) |

## Socket.io Events

Connections authenticate with `{ auth: { token } }` using the 30-minute access JWT.

### Client → Server
```javascript
socket.emit('addUser', userData)                                // Register connected user
socket.emit('sendMessage', messageData)                         // Send real-time message
socket.emit('setIncognito', { senderId, receiverId, isIncognito })
socket.emit('getIncognitoState', { senderId, receiverId })
```

### Server → Client
```javascript
socket.on('getMessage', messageData)          // Receive message
socket.on('getUsers', userList)               // Updated online user list
socket.on('incognitoUpdated', incognitoData)  // Incognito status change
socket.on('messageDeleted', deletionData)     // Real-time Delete for me / everyone update
socket.on('chatCleared', clearData)           // Per-user Clear Chat sync across caller tabs
socket.on('authExpired', expiryInfo)          // Notify socket client when access JWT expires
```

## Deployment Checklist

Before deploying to production:

- [ ] Set `NODE_ENV=production` and ensure `SERVER_URL` uses `https://`
- [ ] Set a strong `JWT_SECRET` (minimum 32 characters) and matching `GOOGLE_CLIENT_ID`
- [ ] Set `ALLOWED_ORIGINS` to your exact HTTPS frontend origin(s) (never `*`)
- [ ] Set `TRUST_PROXY` to your proxy hop count or CIDR (e.g. `1` on Render/behind a reverse proxy) so HTTPS detection and `__Host-` / `SameSite=None` cookies work reliably
- [ ] Verify `.env` variables are set on your hosting platform and MongoDB Atlas allows server connections
- [ ] Run `npm install --production` to install only production dependencies
- [ ] Keep `incognitoConversations` in Redis instead of memory if scaling across multiple instances

## Example Usage

### Send Message via REST API
```bash
POST /message/add
{
  "conversationId": "conv_123",
  "senderId": "user_1",
  "receiverId": "user_2",
  "text": "Hello!",
  "type": "text"
}
```

### Real-time Message via Socket.io
```javascript
socket.emit('sendMessage', {
  conversationId: 'conv_123',
  senderId: 'user_1',
  receiverId: 'user_2',
  text: 'Hello!',
  type: 'text'
});
```
