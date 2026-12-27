export class HttpError extends Error {
  constructor(status, message, data) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

/** Express 4 does not catch rejected promises; without this a bad request can crash the process. */
export const wrap = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

export const logError = context => error => console.error(`[${context}]`, error);
