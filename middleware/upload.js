const multer = require('multer');
const {
    MAX_FILE_SIZE_BYTES,
    validateFileExtensionAndMime
} = require('../utils/file-validation');

const upload = multer({
    storage: multer.memoryStorage(),
    defParamCharset: 'utf8',
    limits: {
        fileSize: MAX_FILE_SIZE_BYTES
    },
    fileFilter: (_request, file, callback) => {
        const validation = validateFileExtensionAndMime(file?.originalname, file?.mimetype);
        if (!validation.valid) {
            const validationError = new Error(validation.message);
            validationError.statusCode = 400;
            return callback(validationError);
        }
        return callback(null, true);
    }
});

const uploadSingleFile = (request, response, next) => {
    upload.single('file')(request, response, (error) => {
        if (!error) {
            return next();
        }

        if (error instanceof multer.MulterError) {
            if (error.code === 'LIMIT_FILE_SIZE') {
                return response.status(413).json({
                    message: 'File is too large. Maximum allowed size is 10 MB.'
                });
            }
            return response.status(400).json({
                message: error.message || 'Invalid file upload request.'
            });
        }

        return response.status(error.statusCode || 400).json({
            message: error.message || 'Unsupported file upload.'
        });
    });
};

module.exports = {
    single: (...args) => upload.single(...args),
    uploadSingleFile
};
