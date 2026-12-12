export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
  }
}

export const badRequest = (msg: string, code = 'BAD_REQUEST') => new HttpError(400, msg, code);
export const unauthorized = (msg = 'Please sign in') => new HttpError(401, msg, 'UNAUTHENTICATED');
export const forbidden = (msg = 'You are not allowed to do this') => new HttpError(403, msg, 'FORBIDDEN');
/** Used for anything the caller may not know exists: identical to a truly missing id. */
export const notFound = (msg = 'Not found') => new HttpError(404, msg, 'NOT_FOUND');
export const conflict = (msg: string, code = 'CONFLICT') => new HttpError(409, msg, code);
export const gone = (msg: string, code = 'GONE') => new HttpError(410, msg, code);
