import ApiError from "../utils/ApiError.js";

function errorHandler(error, req, res, _next) {
  let apiError;
  if (error instanceof ApiError) {
    apiError = error;
  } else if (error instanceof SyntaxError && error.status === 400 && "body" in error) {
    apiError = new ApiError(400, "Malformed JSON in request body");
  } else if (error?.type === "entity.too.large" || error?.status === 413) {
    apiError = new ApiError(413, "Request payload is too large");
  } else {
    const rawStatus = Number.isInteger(error?.statusCode)
      ? error.statusCode
      : Number.isInteger(error?.status)
        ? error.status
        : null;
    if (rawStatus !== null && rawStatus >= 400 && rawStatus < 500) {
      apiError = new ApiError(
        rawStatus,
        error.expose !== false && error.message ? error.message : "Bad request",
      );
    } else {
      apiError = new ApiError(500, "Internal server error");
    }
  }

  if (apiError.statusCode >= 500) {
    console.error("[errorHandler]", {
      requestId: req?.id || req?.headers?.["x-request-id"] || null,
      method: req?.method || null,
      route: req?.originalUrl || req?.url || null,
      statusCode: apiError.statusCode,
      code: error?.code || null,
      message: error?.message || String(error),
      stack: error?.stack || null,
    });
  }

  const body = { status: "error", message: apiError.message };
  if (Array.isArray(apiError.errors)) {
    body.errors = apiError.errors;
  }
  if (apiError.details && typeof apiError.details === "object") {
    body.details = apiError.details;
  }

  res.status(apiError.statusCode).json(body);
}

export default errorHandler;
