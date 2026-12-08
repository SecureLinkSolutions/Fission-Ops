import { Request, Response } from 'express';
import multer from 'multer';

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

// Accepts a single `file` field; used by every document/email upload route
// (IOC extraction, bulk entity import) so the size limit and error shape
// stay consistent across them.
export function uploadSingleFile(req: Request, res: Response, next: (err?: unknown) => void) {
  upload.single('file')(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is larger than the 20 MB limit' : err.message;
      res.status(400).json({ error: message, code: 'UPLOAD_ERROR' });
      return;
    }
    next(err);
  });
}
