class AppError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

const badRequest = (msg, extra) => new AppError(400, "BAD_REQUEST", msg, extra);
const unauthorized = (msg = "Please log in.") => new AppError(401, "UNAUTHORIZED", msg);
const forbidden = (msg = "You are not allowed to do that.") => new AppError(403, "FORBIDDEN", msg);
const notFound = (msg = "Not found.") => new AppError(404, "NOT_FOUND", msg);

module.exports = { AppError, badRequest, unauthorized, forbidden, notFound };
