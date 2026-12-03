class ApiError extends Error {
  constructor(statusCode, message, options = {}) {
    super(message);
    this.name = "ApiError";
    this.statusCode = statusCode;
    if (options && options.details !== undefined) {
      this.details = options.details;
    }
    Error.captureStackTrace(this, this.constructor);
  }
}

export default ApiError;
